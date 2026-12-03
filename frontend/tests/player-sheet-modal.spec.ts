import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useCampaignStore } from '~/stores/campaign'
import { AUTOSAVE_DELAY_MS, NO_SHEET_YET, useCharacterStore, usePlayerSheetStore } from '~/stores/character'
import ParticipantsPanel from '~/components/ParticipantsPanel.vue'
import SheetCoreTab from '~/components/character/SheetCoreTab.vue'
import DerivedStat from '~/components/character/DerivedStat.vue'
import type { Participant } from '~/types/campaign'
import { makeCharacter } from './character-fixture'

// 2026-12-03: the master clicks a player in "Participantes" and gets that player's whole sheet,
// editable. Players never get the button, and the master's own row has no sheet.
const apis = new Map<string, Record<string, ReturnType<typeof vi.fn>>>()
function apiFor(target: string | null) {
  const key = target ?? 'me'
  if (!apis.has(key)) apis.set(key, { getCharacter: vi.fn(), saveSheet: vi.fn() })
  return apis.get(key)!
}
vi.stubGlobal('useCharacterApi', (target: string | null = null) => apiFor(target))
vi.stubGlobal('useCampaignStore', () => useCampaignStore())
vi.stubGlobal('useCharacterStore', () => useCharacterStore())

enableAutoUnmount(afterEach)

const stubs = { SheetCoreTab, DerivedStat, InventoryPanel: true, SpellList: true, SavedRollList: true, FeatureList: true, Teleport: true }

let counter = 0
let lia: Participant
let master: Participant

function signIn(role: 'Master' | 'Player') {
  useCampaignStore().session = {
    campaignId: 'c1', playerCode: '1234', masterCode: role === 'Master' ? '9999' : null,
    participantId: role === 'Master' ? master.id : lia.id, displayName: role === 'Master' ? 'Mestre' : 'Lia', role, participantToken: 't'
  } as never
  useCampaignStore().snapshot = { participants: [master, lia] } as never
}

function mountPanel() {
  return mount(ParticipantsPanel, { props: { participants: [master, lia] }, global: { stubs }, attachTo: document.body })
}

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  apis.clear()
  counter++
  // A fresh id per test: player sheet stores live for the page's life, as in the app.
  lia = { id: `lia-${counter}`, displayName: 'Lia', role: 'Player', isOnline: true, initiativeModifier: null } as Participant
  master = { id: `m-${counter}`, displayName: 'Mestre', role: 'Master', isOnline: true, initiativeModifier: null } as Participant
})
afterEach(() => { vi.useRealTimers() })

describe('mestre abre a ficha do jogador pelo painel de participantes', () => {
  it('o mestre vê o botão só nos jogadores; o jogador não vê nenhum', () => {
    signIn('Master')
    const wrapper = mountPanel()
    expect(wrapper.findAll('[data-open-player-sheet]').map(x => x.attributes('data-open-player-sheet'))).toEqual([lia.id])
    wrapper.unmount()

    signIn('Player')
    expect(mountPanel().find('[data-open-player-sheet]').exists()).toBe(false)
  })

  it('clicar abre a ficha completa do jogador, com as cinco abas e o aviso de edição do mestre', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id, sheet: { ...makeCharacter().sheet, characterName: 'Lia, a Ladina' } }))
    const wrapper = mountPanel()

    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    const modal = wrapper.get('[data-player-sheet-modal]')
    expect(modal.attributes('aria-label')).toBe('Ficha de Lia')
    expect(modal.get('[data-master-eyebrow]').text()).toContain('Ficha de Lia')
    expect(modal.get('h1').text()).toBe('Lia, a Ladina')
    expect(modal.findAll('[data-tab]').map(x => x.attributes('data-tab'))).toEqual(['ficha', 'caracteristicas', 'mochila', 'magias', 'rolagens'])
    expect(apiFor(lia.id).getCharacter).toHaveBeenCalledWith(expect.anything(), { ifExists: true })
    expect(apiFor(null).getCharacter).not.toHaveBeenCalled()
  })

  it('o mestre edita um atributo e a gravação vai para a ficha do jogador', async () => {
    signIn('Master')
    const loaded = makeCharacter({ participantId: lia.id })
    apiFor(lia.id).getCharacter.mockResolvedValue(loaded)
    apiFor(lia.id).saveSheet.mockResolvedValue(makeCharacter({ participantId: lia.id, version: 'v2' }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    const input = wrapper.get('[data-player-sheet-modal] [data-field="dexterity"]')
    ;(input.element as HTMLInputElement).value = '16'
    await input.trigger('input')
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS)
    await flushPromises()

    expect(apiFor(lia.id).saveSheet).toHaveBeenCalledTimes(1)
    expect(apiFor(lia.id).saveSheet.mock.calls[0]![1]).toMatchObject({ dexterity: 16 })
    expect(apiFor(null).saveSheet).not.toHaveBeenCalled()
  })

  it('jogador sem ficha: mostra o aviso e o mestre pode criar', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter
      .mockRejectedValueOnce(Object.assign(new Error('Você ainda não tem ficha.'), { status: 404 }))
      .mockResolvedValueOnce(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-sheet-missing]').text()).toContain('Lia ainda não tem ficha')
    await wrapper.get('[data-create-sheet]').trigger('click')
    await flushPromises()

    expect(apiFor(lia.id).getCharacter).toHaveBeenLastCalledWith(expect.anything(), { ifExists: false })
    expect(wrapper.find('[data-sheet-missing]').exists()).toBe(false)
    expect(wrapper.findAll('[data-tab]')).toHaveLength(5)
  })

  it('Esc e o botão fechar fecham a ficha', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    await wrapper.get('[data-player-sheet-modal]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-player-sheet-modal]').exists()).toBe(false)

    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()
    await wrapper.get('[data-close-player-sheet]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-player-sheet-modal]').exists()).toBe(false)
  })

  it('o menu do botão direito também oferece "Abrir ficha" para jogadores', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    const rows = wrapper.findAll('.participant-list li')

    await rows[0]!.trigger('contextmenu')
    expect(wrapper.find('[data-menu-open-sheet]').exists()).toBe(false)
    await rows[1]!.trigger('contextmenu')
    await wrapper.get('[data-menu-open-sheet]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-player-sheet-modal]').exists()).toBe(true)
  })

  it('o jogador saindo da mesa fecha a ficha aberta', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    await wrapper.setProps({ participants: [master] })

    expect(wrapper.find('[data-player-sheet-modal]').exists()).toBe(false)
  })
})

describe('foco ao fechar a ficha do jogador', () => {
  it('fechar devolve o foco à linha do jogador', async () => {
    vi.useRealTimers()
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    await wrapper.get('[data-close-player-sheet]').trigger('click')
    await flushPromises()

    expect(document.activeElement).toBe(wrapper.get(`[data-open-player-sheet="${lia.id}"]`).element)
  })

  it('jogador saindo da mesa: o foco vai para o título do painel', async () => {
    vi.useRealTimers()
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    await wrapper.setProps({ participants: [master] })
    await flushPromises()

    expect(document.activeElement).toBe(wrapper.get('#participants-title').element)
  })

  it('troca de sessão com a ficha aberta fecha a ficha', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    useCampaignStore().session = { ...useCampaignStore().session!, participantToken: 'outro-token' }
    await flushPromises()

    expect(wrapper.find('[data-player-sheet-modal]').exists()).toBe(false)
  })
})

describe('ficha fechada pela mesa (não pelo mestre)', () => {
  it('jogador sai com uma edição não salva: o painel avisa que ela se perdeu', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    apiFor(lia.id).saveSheet.mockRejectedValue(Object.assign(new Error('Jogador não encontrado nesta campanha.'), { status: 404 }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()
    usePlayerSheetStore(lia.id).editSheet({ characterName: 'Perdida' })

    await wrapper.setProps({ participants: [master] })
    await flushPromises()

    expect(wrapper.find('[data-player-sheet-modal]').exists()).toBe(false)
    expect(wrapper.get('[role="alert"]').text()).toContain('Lia saiu da mesa. A última mudança na ficha de Lia não foi salva.')
  })

  it('sem edição pendente, fecha sem aviso', async () => {
    signIn('Master')
    apiFor(lia.id).getCharacter.mockResolvedValue(makeCharacter({ participantId: lia.id }))
    const wrapper = mountPanel()
    await wrapper.get(`[data-open-player-sheet="${lia.id}"]`).trigger('click')
    await flushPromises()

    await wrapper.setProps({ participants: [master] })
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })
})

describe('contrato com o backend', () => {
  it('a mensagem "ainda não tem ficha" é a de CharacterService.NoSheetYet', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const source = readFileSync(join(__dirname, '..', '..', 'backend', 'src', 'Companion.Application', 'Characters', 'CharacterService.cs'), 'utf8')
    const message = /public const string NoSheetYet = "([^"]+)"/.exec(source)?.[1]
    expect(message).toBeTruthy()
    expect(message).toContain(NO_SHEET_YET)
  })
})
