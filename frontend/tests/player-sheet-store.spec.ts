import { createPinia, setActivePinia } from 'pinia'
import { useCampaignStore } from '~/stores/campaign'
import { AUTOSAVE_DELAY_MS, dispatchCharacterChanged, resetPlayerSheetStores, useCharacterStore, usePlayerSheetStore } from '~/stores/character'
import { makeCharacter } from './character-fixture'

// 2026-12-03: the master opens a player's sheet from the table. Its store aims every call at that
// player (useCharacterApi(id)), only looks (ifExists) until the master asks to create the sheet, and
// keeps its own write queue and realtime filter apart from the caller's own sheet.
const apis = new Map<string, Record<string, ReturnType<typeof vi.fn>>>()
function apiFor(target: string | null) {
  const key = target ?? 'me'
  if (!apis.has(key)) apis.set(key, { getCharacter: vi.fn(), saveSheet: vi.fn(), addItem: vi.fn() })
  return apis.get(key)!
}
vi.stubGlobal('useCharacterApi', (target: string | null = null) => apiFor(target))
vi.stubGlobal('useCampaignStore', () => useCampaignStore())
vi.stubGlobal('useCharacterStore', () => useCharacterStore())

function notFound() {
  return Object.assign(new Error('Você ainda não tem ficha.'), { status: 404 })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

let counter = 0
/** A fresh player id per test: the player stores are kept for the page's life, like in the app. */
let player = ''

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  apis.clear()
  player = `p${++counter}`
  useCampaignStore().session = { campaignId: 'c1', playerCode: '1234', masterCode: '9999', participantId: 'm1', displayName: 'Mestre', role: 'Master', participantToken: 'tm' } as never
})
afterEach(() => { vi.useRealTimers() })

describe('ficha de jogador aberta pelo mestre', () => {
  it('olhar usa ifExists: jogador sem ficha fica "missing" e nada é criado', async () => {
    apiFor(player).getCharacter.mockRejectedValue(notFound())
    const store = usePlayerSheetStore(player)

    await store.load()

    expect(apiFor(player).getCharacter).toHaveBeenCalledWith(expect.objectContaining({ participantToken: 'tm' }), { ifExists: true })
    expect(store.missing).toBe(true)
    expect(store.character).toBeNull()
    expect(apiFor(null).getCharacter).not.toHaveBeenCalled()
  })

  it('criar pede a ficha sem ifExists e limpa o "missing"', async () => {
    apiFor(player).getCharacter.mockRejectedValueOnce(notFound()).mockResolvedValueOnce(makeCharacter({ participantId: player }))
    const store = usePlayerSheetStore(player)
    await store.load()

    await store.create()

    expect(apiFor(player).getCharacter).toHaveBeenLastCalledWith(expect.anything(), { ifExists: false })
    expect(store.missing).toBe(false)
    expect(store.character?.participantId).toBe(player)
  })

  it('404 de jogador que saiu da mesa não é "missing" (não oferece "Criar ficha")', async () => {
    apiFor(player).getCharacter.mockRejectedValue(Object.assign(new Error('Jogador não encontrado nesta campanha.'), { status: 404 }))
    const store = usePlayerSheetStore(player)

    await store.load()

    expect(store.missing).toBe(false)
    expect(store.error).toBe('Jogador não encontrado nesta campanha.')
  })

  it('outro erro (rede, 403) não é "missing": mostra o erro', async () => {
    apiFor(player).getCharacter.mockRejectedValue(Object.assign(new Error('Somente o mestre pode abrir a ficha de outro participante.'), { status: 403 }))
    const store = usePlayerSheetStore(player)

    await store.load()

    expect(store.missing).toBe(false)
    expect(store.error).toContain('Somente o mestre')
  })

  it('a edição do mestre grava na ficha do jogador, não na própria', async () => {
    const loaded = makeCharacter({ participantId: player })
    apiFor(player).getCharacter.mockResolvedValue(loaded)
    apiFor(player).saveSheet.mockResolvedValue(makeCharacter({ participantId: player, version: 'v2' }))
    const store = usePlayerSheetStore(player)
    await store.load()

    store.editSheet({ characterName: 'Renomeado' })
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS)

    expect(apiFor(player).saveSheet).toHaveBeenCalledTimes(1)
    expect(apiFor(player).saveSheet.mock.calls[0]![1]).toMatchObject({ characterName: 'Renomeado' })
    expect(apiFor(player).saveSheet.mock.calls[0]![2]).toBe(loaded.version)
    expect(apiFor(null).saveSheet).not.toHaveBeenCalled()
    expect(store.saveState).toBe('saved')
  })

  it('run() de itens usa a API do jogador', async () => {
    apiFor(player).getCharacter.mockResolvedValue(makeCharacter({ participantId: player }))
    apiFor(player).addItem.mockResolvedValue(makeCharacter({ participantId: player }))
    const store = usePlayerSheetStore(player)
    await store.load()

    const ok = await store.run((api, session) => api.addItem(session, { name: 'Presente' } as never))

    expect(ok).toBe(true)
    expect(apiFor(player).addItem).toHaveBeenCalledTimes(1)
  })

  it('a fila de gravação do jogador não espera a da própria ficha', async () => {
    const own = useCharacterStore()
    const ownLoad = deferred<ReturnType<typeof makeCharacter>>()
    apiFor(null).getCharacter.mockReturnValue(ownLoad.promise)
    apiFor(player).getCharacter.mockResolvedValue(makeCharacter({ participantId: player }))
    void own.load()

    await usePlayerSheetStore(player).load()

    expect(usePlayerSheetStore(player).character?.participantId).toBe(player)
    ownLoad.resolve(makeCharacter())
  })

  it('o mesmo jogador reaberto usa a mesma store; jogadores diferentes, stores diferentes', () => {
    expect(usePlayerSheetStore(player)).toBe(usePlayerSheetStore(player))
    expect(usePlayerSheetStore(player)).not.toBe(usePlayerSheetStore(`${player}-outro`))
    expect(usePlayerSheetStore(player)).not.toBe(useCharacterStore())
  })
})

describe('CharacterChanged com a ficha do jogador aberta', () => {
  // viewers = 1 is what CharacterSheetView sets while the dialog shows this player (closed ones skip the event).
  function onScreen(store: ReturnType<typeof usePlayerSheetStore>) { store.viewers = 1; return store }
  it('recarrega a ficha do jogador quando o id é dele', async () => {
    apiFor(player).getCharacter.mockResolvedValue(makeCharacter({ participantId: player }))
    const store = onScreen(usePlayerSheetStore(player))
    await store.load()
    apiFor(player).getCharacter.mockResolvedValue(makeCharacter({ participantId: player, version: 'v9' }))

    await dispatchCharacterChanged(player)

    expect(apiFor(player).getCharacter).toHaveBeenCalledTimes(2)
    expect(store.character?.version).toBe('v9')
  })

  it('ignora o evento de outro jogador e não toca a própria ficha do mestre', async () => {
    apiFor(player).getCharacter.mockResolvedValue(makeCharacter({ participantId: player }))
    await onScreen(usePlayerSheetStore(player)).load()

    await dispatchCharacterChanged('outro-jogador')

    expect(apiFor(player).getCharacter).toHaveBeenCalledTimes(1)
    expect(apiFor(null).getCharacter).not.toHaveBeenCalled()
  })

  it('uma edição do mestre ainda gravando adia a recarga até a gravação terminar', async () => {
    apiFor(player).getCharacter.mockResolvedValue(makeCharacter({ participantId: player }))
    const save = deferred<ReturnType<typeof makeCharacter>>()
    apiFor(player).saveSheet.mockReturnValue(save.promise)
    const store = onScreen(usePlayerSheetStore(player))
    await store.load()
    store.editSheet({ characterName: 'Do mestre' })

    await dispatchCharacterChanged(player)
    expect(store.remoteChangePending).toBe(true)
    expect(store.draft?.characterName).toBe('Do mestre')

    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS)
    save.resolve(makeCharacter({ participantId: player, version: 'v2' }))
    await vi.runAllTimersAsync()
    expect(store.remoteChangePending).toBe(false)
    expect(apiFor(player).getCharacter).toHaveBeenCalledTimes(2)
  })
})

describe('troca de sessão', () => {
  it('resetPlayerSheetStores limpa as fichas de jogador abertas', async () => {
    apiFor(player).getCharacter.mockResolvedValue(makeCharacter({ participantId: player }))
    const store = usePlayerSheetStore(player)
    await store.load()

    resetPlayerSheetStores()

    expect(store.character).toBeNull()
    expect(store.draft).toBeNull()
  })
})
