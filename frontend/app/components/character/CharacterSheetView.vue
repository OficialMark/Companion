<script setup lang="ts">
import SheetCoreTab from '~/components/character/SheetCoreTab.vue'
import InventoryPanel from '~/components/character/InventoryPanel.vue'
import SpellList from '~/components/character/SpellList.vue'
import SavedRollList from '~/components/character/SavedRollList.vue'
import FeatureList from '~/components/character/FeatureList.vue'
import { provide } from 'vue'
import { RELOAD_DISCARDS_EDITS, SHEET_STORE, useCharacterStore, usePlayerSheetStore, useSheetAutosaveGuards } from '~/stores/character'
/**
 * The player's "Ficha" screen (spec 011, US1). Tabs for the sheet, the bag, spells and saved rolls.
 * Loads the caller's own character; the server decides whose it is from the session (FR-003).
 *
 * With `player` it is the master's view of that player's sheet (2026-12-03): the same tabs, all
 * editable, on a store aimed at participants/{id}. The store is provided to every tab and modal
 * below, so they edit this player's sheet without knowing whose it is.
 */
const props = defineProps<{ player?: { id: string; name: string } | null }>()
const character = props.player ? usePlayerSheetStore(props.player.id) : useCharacterStore()
provide(SHEET_STORE, character)
const store = useCampaignStore()
const forMaster = Boolean(props.player)

type Tab = 'ficha' | 'caracteristicas' | 'mochila' | 'magias' | 'rolagens'
const TABS: { key: Tab; label: string; icon: string }[] = [
  { key: 'ficha', label: 'Ficha', icon: 'lucide:scroll-text' },
  { key: 'caracteristicas', label: 'Características', icon: 'lucide:sparkles' },
  { key: 'mochila', label: 'Mochila', icon: 'lucide:backpack' },
  { key: 'magias', label: 'Magias', icon: 'lucide:wand-sparkles' },
  { key: 'rolagens', label: 'Rolagens', icon: 'lucide:dices' }
]
const tab = ref<Tab>('ficha')

const SAVE_LABEL: Record<string, string> = {
  idle: '', saving: 'Salvando…', saved: 'Salvo', error: 'Não foi possível salvar', conflict: 'A ficha mudou em outro aparelho'
}

// The master's view always reads fresh: the player may have played a whole session since the last open.
// A load waits in the store's write queue, behind a save still in flight from the previous open. Until
// that load lands the copy kept from the last open is NOT shown: an edit on it would be overwritten by
// the load (which resets the draft) without a word.
const fresh = ref(!forMaster)
/** The master's reload failed: the old copy stays hidden behind the error and "Tentar novamente". */
const reloadFailed = ref(false)
async function loadForMaster() {
  // A retry hides the old copy again until this load lands, exactly like the first open.
  fresh.value = false
  reloadFailed.value = false
  await character.load()
  reloadFailed.value = Boolean(character.error) && !character.missing
  fresh.value = true
}
onMounted(() => {
  character.viewers++
  if (!forMaster) { if (!character.character) void character.load(); return }
  void loadForMaster()
})
function retry() { void (forMaster ? loadForMaster() : character.load()) }
onBeforeUnmount(() => {
  character.viewers = Math.max(0, character.viewers - 1)
  void character.flush()
})
useSheetAutosaveGuards(character)

/** After a conflict the newer server version wins; local edits not saved yet are lost, so ask first. */
function reloadSheet() {
  if (character.stale && !window.confirm(RELOAD_DISCARDS_EDITS)) return
  void character.load()
}

// WAI-ARIA tabs: roving tabindex, arrows move and select (automatic activation), Home and End jump.
const tabId = (key: Tab) => `character-tab-${key}`
function onTabKeydown(event: KeyboardEvent, index: number) {
  const last = TABS.length - 1
  const next = event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
    : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
      : event.key === 'Home' ? 0
        : event.key === 'End' ? last
          : null
  if (next === null) return
  event.preventDefault()
  tab.value = TABS[next]!.key
  document.getElementById(tabId(TABS[next]!.key))?.focus()
}

const ownerName = computed(() => props.player?.name || store.session?.displayName)
const title = computed(() => character.draft?.characterName || ownerName.value || 'Seu personagem')
const subtitle = computed(() => {
  const draft = character.draft
  if (!draft) return ''
  return [draft.species, draft.className && `${draft.className} ${draft.level}`, draft.background].filter(Boolean).join(' · ')
})
</script>

<template>
  <section class="character-view" aria-labelledby="character-title" data-character-view :data-master-view="forMaster || undefined">
    <header class="character-header">
      <div class="character-heading">
        <p v-if="forMaster" class="eyebrow" data-master-eyebrow><Icon name="lucide:crown" />Ficha de {{ props.player?.name }} · edição do mestre</p>
        <p v-else class="eyebrow"><Icon name="lucide:user-round" />Ficha pessoal</p>
        <h1 id="character-title">{{ title }}</h1>
        <p v-if="subtitle" class="character-subtitle">{{ subtitle }}</p>
      </div>
      <p
        class="save-state"
        :data-save-state="character.saveState"
        role="status"
        aria-live="polite"
      >
        <template v-if="character.saveState === 'saving'"><Icon name="lucide:loader-circle" class="spin" />{{ SAVE_LABEL.saving }}</template>
        <template v-else-if="character.saveState === 'saved'"><Icon name="lucide:check" />{{ SAVE_LABEL.saved }}</template>
        <template v-else-if="character.saveState === 'error'">
          <Icon name="lucide:circle-alert" />{{ SAVE_LABEL.error }}
          <button type="button" class="button ghost small" data-retry-save @click="character.flush()">Tentar de novo</button>
        </template>
        <template v-else-if="character.saveState === 'conflict'">
          <Icon name="lucide:refresh-ccw" />{{ SAVE_LABEL.conflict }}
          <button type="button" class="button ghost small" data-reload-sheet @click="reloadSheet">Recarregar ficha</button>
        </template>
      </p>
    </header>

    <div v-if="!fresh || (character.loading && !character.character)" class="loading-state" role="status" data-sheet-loading>
      <Icon name="lucide:loader-circle" class="spin" size="2rem" /><span>Abrindo a ficha…</span>
    </div>
    <div v-else-if="!character.character && character.missing" class="fatal-state" data-sheet-missing>
      <h2>{{ props.player?.name }} ainda não tem ficha</h2>
      <p>A ficha aparece quando o jogador abre a tela Ficha pela primeira vez. Você pode criá-la agora e preencher por ele.</p>
      <button class="button primary" type="button" data-create-sheet :disabled="character.loading" @click="character.create()"><Icon name="lucide:file-plus" />Criar ficha</button>
    </div>
    <div v-else-if="!character.character || reloadFailed" class="fatal-state" data-sheet-error>
      <h2>Não foi possível abrir a ficha</h2>
      <p>{{ character.error }}</p>
      <button class="button primary" type="button" @click="retry"><Icon name="lucide:refresh-cw" />Tentar novamente</button>
    </div>
    <template v-else>
      <nav class="character-tabs" role="tablist" aria-label="Partes da ficha">
        <button
          v-for="(item, index) in TABS"
          :id="tabId(item.key)"
          :key="item.key"
          type="button"
          role="tab"
          class="character-tab"
          :data-tab="item.key"
          :aria-selected="tab === item.key"
          aria-controls="character-tab-panel"
          :tabindex="tab === item.key ? 0 : -1"
          @click="tab = item.key"
          @keydown="onTabKeydown($event, index)"
        >
          <Icon :name="item.icon" /><span>{{ item.label }}</span>
        </button>
      </nav>
      <p v-if="character.error && character.saveState !== 'conflict'" class="form-error" role="alert">{{ character.error }}</p>
      <ul v-if="character.notices.length" class="character-notices" role="status">
        <li v-for="notice in character.notices" :key="notice"><Icon name="lucide:info" />{{ notice }}</li>
      </ul>
      <div id="character-tab-panel" class="character-tab-panel" role="tabpanel" tabindex="0" :aria-labelledby="tabId(tab)">
        <SheetCoreTab v-if="tab === 'ficha'" />
        <FeatureList v-else-if="tab === 'caracteristicas'" />
        <InventoryPanel v-else-if="tab === 'mochila'" />
        <SpellList v-else-if="tab === 'magias'" />
        <SavedRollList v-else />
      </div>
    </template>
  </section>
</template>
