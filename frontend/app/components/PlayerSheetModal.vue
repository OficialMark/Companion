<script setup lang="ts">
import CharacterSheetView from '~/components/character/CharacterSheetView.vue'
import { usePlayerSheetStore } from '~/stores/character'
import { trapTab } from '~/utils/focus'

/**
 * The master clicked a player at the table (2026-12-03): that player's whole sheet, every tab
 * editable, in a dialog over the Mesa. CharacterSheetView does the work on a store aimed at this
 * player; edits save by themselves. Closing first sends what is still waiting and stays open if that
 * save fails, so the master never loses an edit without seeing why.
 */
const props = defineProps<{ player: { id: string; name: string } }>()
const emit = defineEmits<{ close: [] }>()
const character = usePlayerSheetStore(props.player.id)
const dialog = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const closing = ref(false)

const UNSAVED_ON_CLOSE = 'A última mudança nesta ficha não foi salva. Fechar mesmo assim e descartar?'

async function requestClose() {
  if (closing.value) return
  closing.value = true
  try {
    // An edit typed during a save in flight goes out in a follow-up save queued AFTER our barrier:
    // repeat until nothing is waiting or a save really failed (bounded, the queue always settles).
    for (let round = 0; round < 5; round++) {
      await character.flush()
      await character.settle()
      if (!character.inFlight && (!character.stale || character.saveState === 'error' || character.saveState === 'conflict')) break
    }
    const failed = character.stale || character.saveState === 'error' || character.saveState === 'conflict'
    if (failed) {
      if (!window.confirm(UNSAVED_ON_CLOSE)) return
      // Discard means discard: the sheet view's unmount flush must not send the edit again.
      character.discard()
    }
    emit('close')
  } finally {
    closing.value = false
  }
}

/** The topmost item, spell, feature, roll or catalog dialog open inside the sheet, if any. */
function nestedDialog() {
  const all = dialog.value?.querySelectorAll<HTMLElement>('[aria-modal="true"]')
  return all?.length ? all[all.length - 1]! : null
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    const nested = nestedDialog()
    if (nested) {
      // Esc meant for an open editor whose own handler did not see it (focus sat on the sheet behind
      // it): hand it to the editor, so Esc still closes the topmost dialog only.
      event.stopPropagation()
      if (!nested.contains(event.target as Node)) {
        const target = nested.querySelector<HTMLElement>('input, select, textarea, button') ?? nested
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      }
      return
    }
    event.stopPropagation()
    // An inline "Remover? Confirmar / cancelar" is up: Esc cancels it, as its own × does.
    const cancel = dialog.value?.querySelector<HTMLButtonElement>('[data-cancel-remove]:not([disabled])')
    if (cancel) { cancel.click(); return }
    void requestClose()
    return
  }
  // Always trap Tab: trapTab narrows to the innermost [aria-modal] around the focus, so with an editor
  // open the cycle stays inside the editor (the editors do not trap Tab themselves).
  if (dialog.value) trapTab(event, dialog.value)
}
// A text selection that ends on the backdrop is not a click on it.
const pressedOnBackdrop = ref(false)
function onBackdropClick() {
  if (pressedOnBackdrop.value) void requestClose()
  pressedOnBackdrop.value = false
}

/**
 * Focus never leaves the dialog for the Mesa behind it. Two holes the overlay's own keydown cannot see:
 * focus landing outside (focusin) and focus dropped to <body> (a closed editor's opener re-rendered),
 * where Tab never reaches the overlay.
 */
const overlay = ref<HTMLElement | null>(null)
function onDocumentFocusin(event: FocusEvent) {
  if (event.target instanceof Node && overlay.value && !overlay.value.contains(event.target)) dialog.value?.focus()
}
function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key !== 'Tab' || !overlay.value || !dialog.value) return
  if (document.activeElement && overlay.value.contains(document.activeElement)) return
  trapTab(event, dialog.value)
}
onMounted(() => {
  document.addEventListener('focusin', onDocumentFocusin)
  document.addEventListener('keydown', onDocumentKeydown)
  void nextTick(() => closeButton.value?.focus())
})
onBeforeUnmount(() => {
  document.removeEventListener('focusin', onDocumentFocusin)
  document.removeEventListener('keydown', onDocumentKeydown)
})
</script>

<template>
  <div
    ref="overlay"
    class="modal-overlay player-sheet-overlay"
    role="dialog"
    aria-modal="true"
    :aria-label="`Ficha de ${props.player.name}`"
    :aria-busy="closing || undefined"
    data-player-sheet-modal
    @mousedown.self="pressedOnBackdrop = true"
    @click.self="onBackdropClick"
    @keydown="onKeydown"
  >
    <div ref="dialog" class="modal-panel player-sheet-modal" tabindex="-1">
      <button
        ref="closeButton"
        class="icon-button player-sheet-close"
        type="button"
        :aria-label="`Fechar a ficha de ${props.player.name}`"
        title="Fechar"
        :disabled="closing"
        data-close-player-sheet
        @click="requestClose"
      ><Icon :name="closing ? 'lucide:loader-circle' : 'lucide:x'" :class="{ spin: closing }" /></button>
      <CharacterSheetView :player="props.player" />
    </div>
  </div>
</template>
