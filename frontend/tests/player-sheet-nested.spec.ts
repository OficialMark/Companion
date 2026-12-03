import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useCampaignStore } from '~/stores/campaign'
import { useCharacterStore, usePlayerSheetStore } from '~/stores/character'
import PlayerSheetModal from '~/components/PlayerSheetModal.vue'
import { makeFighter } from './player-roll-fixture'

// 2026-12-03, critic round 1: every editor opened inside the master's view of a player writes to THAT
// player's sheet (useCharacterApi(id)), never to participants/me; Esc inside an editor closes only the
// editor; closing the sheet waits for the save and asks before dropping a failed one; reopening never
// shows (and lets the master edit) the copy kept from the previous open.
const apis = new Map<string, Record<string, ReturnType<typeof vi.fn>>>()
const METHODS = ['getCharacter', 'saveSheet', 'addItem', 'addSpell', 'addFeature', 'addRoll', 'addItemFromCatalog', 'listCatalogItems', 'listCatalogSpells', 'getCatalogItem']
function apiFor(target: string | null) {
  const key = target ?? 'me'
  if (!apis.has(key)) apis.set(key, Object.fromEntries(METHODS.map(name => [name, vi.fn()])))
  return apis.get(key)!
}
vi.stubGlobal('useCharacterApi', (target: string | null = null) => apiFor(target))
vi.stubGlobal('useCampaignStore', () => useCampaignStore())
vi.stubGlobal('useCharacterStore', () => useCharacterStore())
vi.stubGlobal('useCompanionApi', () => ({ request: vi.fn(), rollDice: vi.fn(), revealDiceRoll: vi.fn() }))

enableAutoUnmount(afterEach)

let counter = 0
let player = { id: '', name: 'Lia' }

beforeEach(() => {
  setActivePinia(createPinia())
  apis.clear()
  player = { id: `lia-${++counter}`, name: 'Lia' }
  const campaign = useCampaignStore()
  campaign.session = { campaignId: 'c1', playerCode: '1234', masterCode: '9999', participantId: 'm1', displayName: 'Mestre', role: 'Master', participantToken: 'tm' } as never
  campaign.connection = 'online'
  campaign.snapshot = { diceRolls: [], participants: [] } as never
  apiFor(player.id).getCharacter.mockResolvedValue(makeFighter({ participantId: player.id }))
  for (const name of ['addItem', 'addSpell', 'addFeature', 'addRoll', 'addItemFromCatalog']) apiFor(player.id)[name]!.mockResolvedValue(makeFighter({ participantId: player.id }))
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

async function open() {
  const wrapper = mount(PlayerSheetModal, { props: { player }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

async function tab(wrapper: Awaited<ReturnType<typeof open>>, key: string) {
  await wrapper.get(`[data-tab="${key}"]`).trigger('click')
  await flushPromises()
}

function onlyPlayerWasCalled(method: string) {
  expect(apiFor(player.id)[method]).toHaveBeenCalledTimes(1)
  expect(apiFor(player.id)[method]!.mock.calls[0]![0]).toMatchObject({ participantToken: 'tm' })
  expect(apis.get('me')?.[method] ?? vi.fn()).not.toHaveBeenCalled()
}

describe('editores dentro da ficha aberta pelo mestre', () => {
  it('Mochila > Novo item grava na ficha do jogador', async () => {
    const wrapper = await open()
    await tab(wrapper, 'mochila')
    await wrapper.get('[data-new-item]').trigger('click')
    await wrapper.get('[data-item-field="name"]').setValue('Presente do mestre')
    await wrapper.get('[data-item-field="category"]').setValue('Gear')
    await wrapper.get('[data-item-editor]').trigger('submit')
    await flushPromises()
    onlyPlayerWasCalled('addItem')
    expect(apiFor(player.id).addItem.mock.calls[0]![1]).toMatchObject({ name: 'Presente do mestre' })
  })

  it('Mochila > Catálogo adiciona na ficha do jogador', async () => {
    // The listing is the same for any sheet (catalog routes carry no participant); only the add must target the player.
    apiFor(null).listCatalogItems.mockResolvedValue({
      items: [{ id: 'corda', name: 'Corda', nameEn: 'Rope', category: 'Gear', subcategory: null, rarity: null, requiresAttunement: false, magicBonus: 0 }],
      total: 1, page: 1, pageSize: 20, attribution: null
    })
    const wrapper = await open()
    await tab(wrapper, 'mochila')
    await wrapper.get('[data-open-catalog]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-add-catalog]').trigger('click')
    await flushPromises()
    onlyPlayerWasCalled('addItemFromCatalog')
    expect(apiFor(player.id).addItemFromCatalog.mock.calls[0]!.slice(1, 3)).toEqual(['corda', 1])
  })

  it('Magias > Nova magia grava na ficha do jogador', async () => {
    const wrapper = await open()
    await tab(wrapper, 'magias')
    await wrapper.get('[data-new-spell]').trigger('click')
    await wrapper.get('[data-spell-field="name"]').setValue('Bênção do mestre')
    await wrapper.get('[data-spell-editor]').trigger('submit')
    await flushPromises()
    onlyPlayerWasCalled('addSpell')
  })

  it('Características > Nova grava na ficha do jogador', async () => {
    const wrapper = await open()
    await tab(wrapper, 'caracteristicas')
    await wrapper.get('[data-new-feature]').trigger('click')
    await wrapper.get('[data-feature-field="name"]').setValue('Dom do mestre')
    await wrapper.get('[data-feature-editor]').trigger('submit')
    await flushPromises()
    onlyPlayerWasCalled('addFeature')
  })

  it('Rolagens > Nova rolagem grava na ficha do jogador', async () => {
    const wrapper = await open()
    await tab(wrapper, 'rolagens')
    await wrapper.get('[data-new-roll]').trigger('click')
    await wrapper.get('[data-roll-name]').setValue('Golpe')
    await wrapper.get('[data-icon="lucide:swords"][role="radio"]').trigger('click')
    await wrapper.get('[data-source-select]').setValue('weapon:sword')
    await wrapper.get('[data-saved-roll-editor]').trigger('submit')
    await flushPromises()
    onlyPlayerWasCalled('addRoll')
  })
})

describe('Esc com um editor aberto dentro da ficha', () => {
  it.each([
    ['rolagens', '[data-new-roll]', '[data-saved-roll-editor]'],
    ['mochila', '[data-new-item]', '[data-item-editor]'],
    ['magias', '[data-new-spell]', '[data-spell-editor]'],
    ['caracteristicas', '[data-new-feature]', '[data-feature-editor]']
  ])('em %s fecha só o editor, a ficha continua aberta', async (key, opener, editor) => {
    const wrapper = await open()
    await tab(wrapper, key)
    await wrapper.get(opener).trigger('click')
    await wrapper.get(editor).trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find(editor).exists()).toBe(false)
    expect(wrapper.emitted('close')).toBeUndefined()

    // With the editor gone, Esc is the sheet's again.
    await wrapper.get('[data-player-sheet-modal]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})

describe('fechar e reabrir a ficha do jogador', () => {
  it('fechar espera a gravação pendente e só então fecha', async () => {
    vi.useFakeTimers()
    let resolveSave!: (value: unknown) => void
    apiFor(player.id).saveSheet.mockReturnValue(new Promise(resolve => { resolveSave = resolve }))
    const wrapper = await open()
    usePlayerSheetStore(player.id).editSheet({ characterName: 'Do mestre' })

    await wrapper.get('[data-close-player-sheet]').trigger('click')
    await flushPromises()
    expect(apiFor(player.id).saveSheet).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('close')).toBeUndefined()

    resolveSave(makeFighter({ participantId: player.id, version: 'v2' }))
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('gravação que falha ao fechar pergunta antes de descartar', async () => {
    apiFor(player.id).saveSheet.mockRejectedValue(Object.assign(new Error('A ficha mudou.'), { status: 409 }))
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    const wrapper = await open()
    usePlayerSheetStore(player.id).editSheet({ characterName: 'Do mestre' })

    await wrapper.get('[data-close-player-sheet]').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('close')).toBeUndefined()

    await wrapper.get('[data-close-player-sheet]').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('reabrir não mostra a cópia antiga enquanto recarrega', async () => {
    const first = await open()
    expect(first.get('h1').text()).toBeTruthy()
    first.unmount()

    let resolveLoad!: (value: unknown) => void
    apiFor(player.id).getCharacter.mockReturnValue(new Promise(resolve => { resolveLoad = resolve }))
    const second = mount(PlayerSheetModal, { props: { player }, attachTo: document.body })
    await flushPromises()
    expect(second.find('[data-sheet-loading]').exists()).toBe(true)
    expect(second.find('[data-field="dexterity"]').exists()).toBe(false)

    const fresh = makeFighter({ participantId: player.id, version: 'v-fresh' })
    fresh.sheet.characterName = 'Versão nova'
    resolveLoad(fresh)
    await flushPromises()
    expect(second.find('[data-sheet-loading]').exists()).toBe(false)
    expect(second.get('h1').text()).toBe('Versão nova')
  })

  it('a ficha fechada não recarrega com CharacterChanged; a aberta, sim', async () => {
    const { dispatchCharacterChanged } = await import('~/stores/character')
    const wrapper = await open()
    await dispatchCharacterChanged(player.id)
    expect(apiFor(player.id).getCharacter).toHaveBeenCalledTimes(2)

    wrapper.unmount()
    await dispatchCharacterChanged(player.id)
    expect(apiFor(player.id).getCharacter).toHaveBeenCalledTimes(2)
  })

  it('jogador sem ficha: CharacterChanged dele troca o aviso pela ficha', async () => {
    const { dispatchCharacterChanged } = await import('~/stores/character')
    apiFor(player.id).getCharacter.mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('Você ainda não tem ficha.'), { status: 404 }))
      .mockResolvedValueOnce(makeFighter({ participantId: player.id }))
    const wrapper = await open()
    expect(wrapper.find('[data-sheet-missing]').exists()).toBe(true)

    await dispatchCharacterChanged(player.id)
    await flushPromises()

    expect(wrapper.find('[data-sheet-missing]').exists()).toBe(false)
    expect(wrapper.findAll('[data-tab]')).toHaveLength(5)
  })
})


describe('rodada 2 do crítico', () => {
  it('Tab no último campo do editor de item volta ao primeiro do editor, não sai para a ficha', async () => {
    const wrapper = await open()
    await tab(wrapper, 'mochila')
    await wrapper.get('[data-new-item]').trigger('click')
    const editor = wrapper.get('[data-item-editor]').element.closest<HTMLElement>('[aria-modal="true"]')!
    const focusable = [...editor.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])')]
    focusable.at(-1)!.focus()

    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    focusable.at(-1)!.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(editor.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(focusable[0])
  })

  it('descartar depois de falha não reenvia a edição ao desmontar', async () => {
    apiFor(player.id).saveSheet.mockRejectedValue(new Error('Sem conexão.'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const wrapper = await open()
    usePlayerSheetStore(player.id).editSheet({ characterName: 'Descartada' })

    await wrapper.get('[data-close-player-sheet]').trigger('click')
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
    await flushPromises()

    expect(apiFor(player.id).saveSheet).toHaveBeenCalledTimes(1)
    expect(usePlayerSheetStore(player.id).stale).toBe(false)
    expect(usePlayerSheetStore(player.id).draft?.characterName).not.toBe('Descartada')
  })

  it('recarga que falha ao reabrir mostra o erro, não a cópia antiga editável', async () => {
    const first = await open()
    first.unmount()
    apiFor(player.id).getCharacter.mockRejectedValueOnce(Object.assign(new Error('Sem conexão com o servidor.'), { status: 0 }))

    const second = mount(PlayerSheetModal, { props: { player }, attachTo: document.body })
    await flushPromises()

    expect(second.get('[data-sheet-error]').text()).toContain('Sem conexão com o servidor.')
    expect(second.find('[data-field="dexterity"]').exists()).toBe(false)

    await second.get('[data-sheet-error] button').trigger('click')
    await flushPromises()
    expect(second.find('[data-sheet-error]').exists()).toBe(false)
    expect(second.find('[data-field="dexterity"]').exists()).toBe(true)
  })
})

describe('rodada 3 do crítico', () => {
  it('"Tentar novamente" esconde a cópia antiga enquanto a nova tentativa carrega', async () => {
    const first = await open()
    first.unmount()
    apiFor(player.id).getCharacter.mockRejectedValueOnce(Object.assign(new Error('Sem conexão com o servidor.'), { status: 0 }))
    const second = mount(PlayerSheetModal, { props: { player }, attachTo: document.body })
    await flushPromises()

    let resolveRetry!: (value: unknown) => void
    apiFor(player.id).getCharacter.mockReturnValueOnce(new Promise(resolve => { resolveRetry = resolve }))
    await second.get('[data-sheet-error] button').trigger('click')
    await flushPromises()

    expect(second.find('[data-sheet-loading]').exists()).toBe(true)
    expect(second.find('[data-tab]').exists()).toBe(false)
    expect(second.find('[data-field="dexterity"]').exists()).toBe(false)

    resolveRetry(makeFighter({ participantId: player.id }))
    await flushPromises()
    expect(second.find('[data-field="dexterity"]').exists()).toBe(true)
  })

  it('Esc com a confirmação de remoção aberta cancela a remoção e mantém a ficha aberta', async () => {
    const wrapper = await open()
    await tab(wrapper, 'magias')
    await wrapper.get('[data-remove-spell]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-cancel-remove]').exists()).toBe(true)

    await wrapper.get('[data-player-sheet-modal]').trigger('keydown', { key: 'Escape' })
    await flushPromises()

    expect(wrapper.find('[data-cancel-remove]').exists()).toBe(false)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('fechar com uma edição digitada durante a gravação em voo não pergunta nada e grava as duas', async () => {
    vi.useFakeTimers()
    const saves: Array<(value: unknown) => void> = []
    apiFor(player.id).saveSheet.mockImplementation(() => new Promise(resolve => { saves.push(resolve) }))
    const confirm = vi.spyOn(window, 'confirm')
    const wrapper = await open()
    const store = usePlayerSheetStore(player.id)
    store.editSheet({ characterName: 'Primeira' })
    await vi.advanceTimersByTimeAsync(500)
    expect(saves).toHaveLength(1)
    store.editSheet({ characterName: 'Segunda' })

    const closing = wrapper.get('[data-close-player-sheet]').trigger('click')
    saves[0]!(makeFighter({ participantId: player.id, version: 'v2' }))
    await vi.advanceTimersByTimeAsync(0)
    await flushPromises()
    expect(saves).toHaveLength(2)
    saves[1]!(makeFighter({ participantId: player.id, version: 'v3' }))
    await closing
    await flushPromises()

    expect(confirm).not.toHaveBeenCalled()
    expect(apiFor(player.id).saveSheet.mock.calls[1]![1]).toMatchObject({ characterName: 'Segunda' })
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('foco caído no body: Tab volta para dentro da ficha', async () => {
    const wrapper = await open()
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(document.activeElement).toBe(document.body)

    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    document.body.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(wrapper.element.contains(document.activeElement)).toBe(true)
  })

  it('foco indo para fora da ficha volta para a ficha', async () => {
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    const wrapper = await open()

    outside.focus()

    expect(wrapper.element.contains(document.activeElement)).toBe(true)
    outside.remove()
  })
})

describe('rodada 4 do crítico', () => {
  it('Esc com o catálogo aberto fecha só o catálogo (também no passo da arma base)', async () => {
    apiFor(null).listCatalogItems.mockImplementation((_session: unknown, params: { mundane?: boolean }) => Promise.resolve({
      items: params.mundane
        ? [{ id: 'axe', name: 'Machado', nameEn: 'Axe', category: 'Weapon', subcategory: null, rarity: null, requiresAttunement: false, magicBonus: 0 }]
        : [{ id: 'magic', name: 'Arma +1', nameEn: 'Weapon +1', category: 'Weapon', subcategory: null, rarity: 'Incomum', requiresAttunement: false, magicBonus: 1, requiresBaseItem: true }],
      total: 1, page: 1, pageSize: 20, attribution: null
    }))
    const wrapper = await open()
    await tab(wrapper, 'mochila')
    await wrapper.get('[data-open-catalog]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-add-catalog]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-base-step]').exists()).toBe(true)

    await wrapper.get('[data-base-step]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.emitted('close')).toBeUndefined()

    // However many Esc the picker needs (base step, then the picker), the sheet stays open until it is gone.
    for (let i = 0; i < 3 && wrapper.find('[data-catalog-picker]').exists(); i++) {
      await wrapper.get('[data-catalog-picker]').trigger('keydown', { key: 'Escape' })
      await flushPromises()
    }
    expect(wrapper.find('[data-catalog-picker]').exists()).toBe(false)
    expect(wrapper.emitted('close')).toBeUndefined()
  })

  it('editor aberto com o foco na ficha atrás: Esc fecha o editor, não a ficha', async () => {
    const wrapper = await open()
    await tab(wrapper, 'mochila')
    await wrapper.get('[data-new-item]').trigger('click')
    expect(wrapper.find('[data-item-editor]').exists()).toBe(true)

    // Focus on the sheet behind the editor (a click on plain panel space, or the focusin guard).
    await wrapper.get('[data-tab="mochila"]').trigger('keydown', { key: 'Escape' })
    await flushPromises()

    expect(wrapper.find('[data-item-editor]').exists()).toBe(false)
    expect(wrapper.emitted('close')).toBeUndefined()
  })
})
