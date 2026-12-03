<script setup lang="ts">
import type { Participant } from '~/types/campaign'
import UserAvatar from './UserAvatar.vue'
import PlayerSheetModal from './PlayerSheetModal.vue'
import { usePlayerSheetStore } from '~/stores/character'

const props = withDefaults(defineProps<{ participants: Participant[]; avatars?: Record<string, string> }>(), { avatars: () => ({}) })
const store = useCampaignStore()
const visibleParticipants = computed(() => props.participants.filter(participant => !participant.isHiddenFromPanel))
const hiddenParticipants = computed(() => props.participants.filter(participant => participant.isHiddenFromPanel))
const contextMenu = ref<{ participantId: string; x: number; y: number } | null>(null)
const busy = ref(false)
const error = ref('')

function openContextMenu(event: MouseEvent, participant: Participant) {
  if (!store.isMaster) return
  event.preventDefault()
  contextMenu.value = {
    participantId: participant.id,
    x: Math.max(8, Math.min(event.clientX, window.innerWidth - 208)),
    y: Math.max(8, Math.min(event.clientY, window.innerHeight - 104))
  }
}

function closeContextMenu() { contextMenu.value = null }

/** 2026-12-03: the master clicks a player to see and edit the whole sheet. */
const contextParticipant = computed(() => props.participants.find(x => x.id === contextMenu.value?.participantId) ?? null)
const canOpenSheet = (participant: Participant) => store.isMaster && participant.role === 'Player'
const openSheet = ref<{ id: string; name: string } | null>(null)
const panel = ref<HTMLElement | null>(null)
function showSheet(participant: Participant) {
  closeContextMenu()
  openSheet.value = { id: participant.id, name: participant.displayName }
}
/**
 * Focus goes back to the player's row (also when the sheet was opened from the right-click menu), or to
 * the panel heading when the row is gone.
 */
function closeSheet() {
  const id = openSheet.value?.id
  openSheet.value = null
  void nextTick(() => {
    const row = panel.value?.querySelector<HTMLElement>(`[data-open-player-sheet="${id}"]`)
    if (row) row.focus()
    else heading.value?.focus()
  })
}
const heading = ref<HTMLElement | null>(null)
/**
 * Closed by the table, not by the master: an edit the server never confirmed cannot be saved any more
 * (the player is gone, or the session changed), so say so instead of dropping it in silence.
 */
function forceCloseSheet(reason: string) {
  const sheet = openSheet.value
  if (!sheet) return
  const draft = usePlayerSheetStore(sheet.id)
  if (draft.stale || draft.saveState === 'error' || draft.saveState === 'conflict')
    error.value = `${reason} A última mudança na ficha de ${sheet.name} não foi salva.`
  closeSheet()
}
// The player left the table, the master lost the role, or the session changed (a reset store under an
// open dialog would show an empty error and miss realtime): the dialog has nothing valid to show.
watch(() => [openSheet.value?.id, store.isMaster, props.participants.map(x => x.id).join()] as const, ([id, master]) => {
  if (!id) return
  if (!master) forceCloseSheet('Você não é mais o mestre desta mesa.')
  else if (!props.participants.some(x => x.id === id)) forceCloseSheet(`${openSheet.value?.name} saiu da mesa.`)
})
watch(() => store.session?.participantToken, () => { forceCloseSheet('A sessão mudou.') })

async function setHidden(participantId: string, hidden: boolean) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  const success = await store.setParticipantPanelVisibility(participantId, hidden)
  if (!success) error.value = store.error || 'Não foi possível atualizar o painel.'
  else closeContextMenu()
  busy.value = false
}

onMounted(() => window.addEventListener('click', closeContextMenu))
onBeforeUnmount(() => window.removeEventListener('click', closeContextMenu))
</script>

<template>
  <section ref="panel" class="panel participants-panel" aria-labelledby="participants-title" @keydown.esc="closeContextMenu">
    <div class="panel-heading">
      <div>
        <p class="eyebrow"><Icon name="lucide:users" />Na mesa</p>
        <h2 id="participants-title" ref="heading" tabindex="-1">Participantes</h2>
      </div>
      <span class="count-pill"><span class="presence-dot online" aria-hidden="true" />{{ visibleParticipants.filter(p => p.isOnline).length }} online</span>
    </div>
    <p v-if="error" class="form-error" role="alert"><Icon name="lucide:circle-alert" />{{ error }}</p>
    <ul class="participant-list">
      <li
        v-for="participant in visibleParticipants"
        :key="participant.id"
        :class="{ offline: !participant.isOnline, removable: store.isMaster }"
        :title="store.isMaster ? 'Clique com o botão direito para remover do painel' : undefined"
        @contextmenu="openContextMenu($event, participant)"
      >
        <button
          v-if="canOpenSheet(participant)"
          type="button"
          class="participant-open"
          :aria-label="`Abrir a ficha de ${participant.displayName}`"
          :title="`Abrir a ficha de ${participant.displayName} (clique com o botão direito para remover do painel)`"
          :data-open-player-sheet="participant.id"
          @click="showSheet(participant)"
        >
          <UserAvatar :name="participant.displayName" :src="avatars[participant.id]" :master="false" />
          <span class="participant-name">
            {{ participant.displayName }}
            <small class="role-label"><Icon name="lucide:scroll-text" />Jogador · ver ficha</small>
          </span>
        </button>
        <template v-else>
          <UserAvatar :name="participant.displayName" :src="avatars[participant.id]" :master="participant.role === 'Master'" />
          <span class="participant-name">
            {{ participant.displayName }}
            <small class="role-label">
              <Icon :name="participant.role === 'Master' ? 'lucide:crown' : 'lucide:user-round'" />
              {{ participant.role === 'Master' ? 'Mestre' : 'Jogador' }}
            </small>
          </span>
        </template>
        <span class="presence-dot" :class="{ online: participant.isOnline }" :title="participant.isOnline ? 'Online' : 'Offline'" :aria-label="participant.isOnline ? 'Online' : 'Offline'" role="img" />
      </li>
    </ul>
    <details v-if="store.isMaster && hiddenParticipants.length" class="hidden-participants">
      <summary>Ocultos do painel ({{ hiddenParticipants.length }})</summary>
      <ul>
        <li v-for="participant in hiddenParticipants" :key="participant.id">
          <button v-if="canOpenSheet(participant)" type="button" class="link-button" :data-open-player-sheet="participant.id" @click="showSheet(participant)">{{ participant.displayName }} <small>· Jogador</small></button>
          <span v-else>{{ participant.displayName }} <small>· {{ participant.role === 'Master' ? 'Mestre' : 'Jogador' }}</small></span>
          <button class="button ghost small" type="button" :disabled="busy || store.connection === 'offline'" @click="setHidden(participant.id, false)">Mostrar</button>
        </li>
      </ul>
    </details>
    <div
      v-if="contextMenu"
      class="participant-context-menu"
      role="menu"
      aria-label="Ações do participante"
      :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
      @click.stop
    >
      <button
        v-if="contextParticipant && canOpenSheet(contextParticipant)"
        type="button"
        role="menuitem"
        data-menu-open-sheet
        @click="showSheet(contextParticipant)"
      >Abrir ficha</button>
      <button
        type="button"
        role="menuitem"
        :disabled="busy || store.connection === 'offline'"
        @click="setHidden(contextMenu.participantId, true)"
      >Remover do painel</button>
    </div>
    <Teleport to="body"><PlayerSheetModal v-if="openSheet" :key="openSheet.id" :player="openSheet" @close="closeSheet" /></Teleport>
  </section>
</template>
