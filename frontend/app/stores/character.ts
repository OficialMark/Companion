import { defineStore } from 'pinia'
import { inject, onBeforeUnmount, onMounted, toRaw, watch, type InjectionKey } from 'vue'
import type { Session } from '~/types/campaign'
import type { Character, CharacterSheetData } from '~/types/character'

export type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'conflict'

export const AUTOSAVE_DELAY_MS = 400
/** CharacterService.NoSheetYet: the 404 of a player who has no sheet yet (ifExists). */
export const NO_SHEET_YET = 'ainda não tem ficha'
export const RELOAD_DISCARDS_EDITS = 'Recarregar descarta as mudanças que ainda não foram salvas. Continuar?'

function sheetData(character: Character): CharacterSheetData {
  return structuredClone(character.sheet)
}

/**
 * One character sheet store (spec 011). Every number shown as "derived" comes from
 * `character.stats`, calculated by the server; the browser never applies a rule (FR-018).
 * Sheet edits go to a local draft and are saved automatically after a short pause.
 *
 * `participantId` null is the caller's own sheet (participants/me). An id is the sheet of that player,
 * opened by the master from the table (2026-12-03): same draft, autosave and write queue, aimed at
 * participants/{id}. Each store has its own timer, generation and queue, so the master's edits to a
 * player never wait behind (nor reset) anything of another sheet.
 */
function defineCharacterStore(id: string, participantId: string | null) {
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * Bumped by `reset()` (another account signed in on this device). A request started under an older
   * generation never touches the store: its answer belongs to the previous session (T079).
   */
  let generation = 0
  /**
   * Every write of this device (sheet autosave, item, equip, spell, saved roll) runs one at a time. The
   * server bumps the sheet version on each of them and answers 409 to concurrent writes of the same
   * owner, so two parallel writes from one device would look like a conflict with another device.
   * Serialized, each request starts after the previous answer and uses its version: a 409 left over
   * means a real change from somewhere else.
   */
  let writeQueue: Promise<unknown> = Promise.resolve()
  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const result = writeQueue.then(task, task)
    writeQueue = result.catch(() => undefined)
    return result
  }
  const api = () => useCharacterApi(participantId)

  return defineStore(id, {
    state: () => ({
      /** The player this store edits for the master; null for the caller's own sheet. */
      participantId,
      /** The master opened a player who has no sheet yet (404): looking never creates one. */
      missing: false,
      /**
       * Sheet views showing this store right now. A player store with none (the master closed the
       * dialog) skips CharacterChanged: the next open reloads anyway, so a closed sheet never costs a GET.
       */
      viewers: 0,
      character: null as Character | null,
      draft: null as CharacterSheetData | null,
      loading: false,
      error: '',
      saveState: 'idle' as SaveState,
      /** Increments on every local edit of the sheet draft. */
      editSequence: 0,
      /** Edit sequence included in the save in flight (or last saved). */
      savedSequence: 0,
      inFlight: false,
      /** A CharacterChanged received while local edits are being saved; consumed after the write settles. */
      remoteChangePending: false,
      notices: [] as string[]
    }),
    getters: {
      stats: state => state.character?.stats ?? null,
      /** True while the draft has edits the server has not confirmed: derived values are stale. */
      stale: state => state.editSequence !== state.savedSequence,
      equippedWeapons: state => (state.character?.items ?? []).filter(item => item.data.category === 'Weapon' && item.data.equipped)
    },
    actions: {
      session() {
        const session = useCampaignStore().session
        if (!session) throw new Error('Sessão encerrada.')
        return session
      },
      /**
       * Guard for one request: the returned check is false once the store was reset or the session
       * changed after the request started, so a late answer of the previous account is dropped.
       */
      ticket() {
        const started = generation
        const token = useCampaignStore().session?.participantToken
        return () => started === generation && useCampaignStore().session?.participantToken === token
      },
      apply(character: Character, { resetDraft = false, preserveDraft = false } = {}) {
        this.character = character
        this.notices = character.notices ?? []
        if (!preserveDraft && (resetDraft || !this.draft || !this.stale)) this.draft = sheetData(character)
      },
      async load({ preserveLocalEdits = false, create = false } = {}) {
        const current = this.ticket()
        const sequence = this.editSequence
        const canApply = () => current() && (!preserveLocalEdits || sequence === this.editSequence)
        this.loading = true
        this.error = ''
        try {
          // In the write queue too: the first GET creates the sheet, and a reload must not overtake a
          // pending write from this device and then be overwritten by that write's older answer.
          const session = this.session()
          // The master only looks: a player without a sheet stays without one until `create()`.
          const character = await enqueueWrite(() => api().getCharacter(session, { ifExists: participantId !== null && !create }))
          if (!canApply()) return
          this.missing = false
          this.editSequence = this.savedSequence
          this.apply(character, { resetDraft: true })
          this.remoteChangePending = false
          if (!preserveLocalEdits) this.saveState = 'idle'
        } catch (error) {
          if (!canApply()) return
          // Only the server's "no sheet yet" 404: a player who left the table (also 404) is an error, not "Criar ficha".
          this.missing = participantId !== null && (error as Error & { status?: number }).status === 404 && (error as Error).message.includes(NO_SHEET_YET)
          this.error = (error as Error).message
        } finally {
          if (current()) this.loading = false
        }
      },
      /**
       * Drops the draft edits the server never confirmed (the master chose to close after a failed save):
       * the draft goes back to the last server copy and nothing is sent again.
       */
      discard() {
        if (autosaveTimer) clearTimeout(autosaveTimer)
        autosaveTimer = undefined
        this.savedSequence = this.editSequence
        if (this.character) this.draft = sheetData(toRaw(this.character))
        this.saveState = 'idle'
        this.remoteChangePending = false
      },
      /** Resolves once every write already queued on this device has settled (saved or failed). */
      settle() { return enqueueWrite(() => Promise.resolve()) },
      /** The master creates the sheet of a player who has none (the same empty sheet the player's first open makes). */
      create() { return this.load({ create: true }) },
      /** Another device of the same account changed the sheet: reload unless there are unsaved edits here. */
      async onRemoteChange(changed: string) {
        if (changed !== (participantId ?? useCampaignStore().session?.participantId)) return
        // Mid-save: remember it and reload once the write settles, instead of dropping another
        // device's change until the next one.
        if (this.stale || this.inFlight) {
          this.remoteChangePending = true
          return
        }
        await this.reconcile()
      },
      /**
       * Refresh after CharacterChanged. An echo from this device keeps the save status and
       * must not overwrite a new edit made while the refresh is in flight.
       */
      async reconcile() {
        await this.load({ preserveLocalEdits: true })
      },
      editSheet(patch: Partial<CharacterSheetData>) {
        if (!this.draft) return
        this.draft = { ...this.draft, ...patch }
        this.editSequence++
        this.saveState = 'saving'
        if (autosaveTimer) clearTimeout(autosaveTimer)
        autosaveTimer = setTimeout(() => { void this.flush() }, AUTOSAVE_DELAY_MS)
      },
      async flush() {
        if (autosaveTimer) clearTimeout(autosaveTimer)
        autosaveTimer = undefined
        if (!this.draft || !this.character || this.inFlight || !this.stale) return
        const current = this.ticket()
        // inFlight covers the wait in the queue too: a second flush meanwhile would only repeat this one.
        this.inFlight = true
        let saved = false
        try {
          saved = await enqueueWrite(async () => {
            if (!current() || !this.draft || !this.character || !this.stale) return false
            // Read at the head of the queue: edits typed while waiting go in, and the version is the one
            // of the last answer (an equip that ran just before bumped it).
            const sequence = this.editSequence
            try {
              const character = await api().saveSheet(this.session(), this.draft, this.character.version)
              if (!current()) return false
              this.savedSequence = sequence
              // Keep the exact local text (including a trailing space and caret position) after the
              // server confirms its normalized snapshot. An explicit reload still uses server text.
              this.apply(character, { preserveDraft: true })
              this.error = ''
              this.saveState = this.stale ? 'saving' : 'saved'
              return true
            } catch (error) {
              if (!current()) return false
              const status = (error as Error & { status?: number }).status
              this.saveState = status === 409 ? 'conflict' : 'error'
              this.error = (error as Error).message
              return false
            }
          })
        } finally {
          if (current()) this.inFlight = false
        }
        // Edits typed while the save was in flight go in a second save.
        if (saved && current() && this.stale) await this.flush()
        else if (current() && this.remoteChangePending && !this.stale && this.saveState !== 'conflict') {
          this.remoteChangePending = false
          await this.reconcile()
        }
      },
      /**
       * Item, spell and roll actions: the server answers with the whole recalculated character. Queued
       * with the sheet saves, so two writes of this device never race each other into a false 409.
       */
      async run(action: (api: ReturnType<typeof useCharacterApi>, session: Session) => Promise<Character>) {
        const current = this.ticket()
        this.error = ''
        return enqueueWrite(async () => {
          if (!current()) return false
          try {
            const character = await action(api(), this.session())
            if (!current()) return false
            this.apply(character)
            return true
          } catch (error) {
            if (current()) this.error = (error as Error).message
            return false
          }
        })
      },
      reset() {
        generation++
        // The previous account's writes still settle, but nothing of the next account waits for them.
        writeQueue = Promise.resolve()
        if (autosaveTimer) clearTimeout(autosaveTimer)
        autosaveTimer = undefined
        this.$reset()
      }
    }
  })
}

/** The player's own character (participants/me). */
export const useCharacterStore = defineCharacterStore('character', null)
export type CharacterStore = ReturnType<typeof useCharacterStore>

const playerSheetStores = new Map<string, ReturnType<typeof defineCharacterStore>>()
/**
 * The sheet of a player the master opened from the table (2026-12-03). One store per player id,
 * kept for the page's life, so reopening the same player keeps its queue and never races itself.
 */
export function usePlayerSheetStore(participantId: string): CharacterStore {
  let define = playerSheetStores.get(participantId)
  if (!define) {
    define = defineCharacterStore(`character-of-${participantId}`, participantId)
    playerSheetStores.set(participantId, define)
  }
  return define()
}

/**
 * CharacterChanged from the hub: the own sheet and the player sheet the master has open refresh.
 * Each store ignores ids that are not its own.
 */
export async function dispatchCharacterChanged(participantId: string) {
  const own = useCharacterStore()
  // Only a player sheet on screen: with data, or showing "no sheet yet" (the player may have just made one).
  const others = [...playerSheetStores.values()].map(define => define()).filter(store => store.viewers > 0)
  await Promise.all([own, ...others].map(store => store.onRemoteChange(participantId)))
}

/**
 * The sheet store the sheet components edit. CharacterSheetView provides a player's store when the
 * master opens one; everywhere else it is the caller's own sheet.
 */
/** A new session on this device: no player sheet of the previous account survives (T079). */
export function resetPlayerSheetStores() {
  for (const define of playerSheetStores.values()) define().reset()
}

export const SHEET_STORE: InjectionKey<CharacterStore> = Symbol('sheet-store')
export function useSheetStore(): CharacterStore {
  return inject(SHEET_STORE, null) ?? useCharacterStore()
}

/**
 * Keeps unsaved sheet edits from getting lost (T077): saves again when the connection comes back
 * and warns before the tab closes while an edit is still unsaved. The beforeunload listener exists
 * only while there is something to lose, so it never blocks the browser's back-forward cache.
 * Call it from the setup of a component that edits the sheet.
 */
export function useSheetAutosaveGuards(store?: CharacterStore) {
  const character = store ?? useSheetStore()
  function onOnline() {
    if (character.stale && character.saveState !== 'conflict') void character.flush()
  }
  function onBeforeUnload(event: BeforeUnloadEvent) {
    if (!character.stale) return
    event.preventDefault()
    // Older browsers show the warning only when returnValue is set.
    event.returnValue = ''
  }
  let guarding = false
  function guard(on: boolean) {
    if (on === guarding) return
    guarding = on
    if (on) window.addEventListener('beforeunload', onBeforeUnload)
    else window.removeEventListener('beforeunload', onBeforeUnload)
  }
  let mounted = false
  const stopWatch = watch(() => character.stale, stale => { if (mounted) guard(stale) })
  onMounted(() => {
    mounted = true
    window.addEventListener('online', onOnline)
    guard(character.stale)
  })
  onBeforeUnmount(() => {
    mounted = false
    stopWatch()
    window.removeEventListener('online', onOnline)
    guard(false)
  })
}
