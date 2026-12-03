import { useCharacterApi } from '~/composables/useCharacterApi'

// 2026-12-03: the same sheet API aims at participants/me (own sheet) or participants/{id} (the
// master's view of a player). Catalog routes never carry a participant.
const request = vi.fn()
vi.stubGlobal('useCompanionApi', () => ({ request }))

const session = { campaignId: 'c1', participantToken: 'tok' } as never

beforeEach(() => { request.mockReset().mockResolvedValue({}) })

describe('useCharacterApi: alvo da ficha', () => {
  it('sem participante usa participants/me', async () => {
    await useCharacterApi().getCharacter(session)
    expect(request).toHaveBeenCalledWith('/campaigns/c1/participants/me/character', {}, 'tok')
  })

  it('com participante usa participants/{id} em leitura, gravação, itens, magias, características e rolagens', async () => {
    const api = useCharacterApi('p2')
    await api.getCharacter(session, { ifExists: true })
    await api.saveSheet(session, {} as never, 'v1')
    await api.addItem(session, {} as never)
    await api.equipItem(session, 'i1', true)
    await api.addSpell(session, {} as never)
    await api.addFeature(session, {} as never)
    await api.addRoll(session, {} as never)
    await api.rest(session, 'Long')

    const paths = request.mock.calls.map(call => call[0] as string)
    expect(paths).toEqual([
      '/campaigns/c1/participants/p2/character?ifExists=true',
      '/campaigns/c1/participants/p2/character',
      '/campaigns/c1/participants/p2/character/items',
      '/campaigns/c1/participants/p2/character/items/i1/equip',
      '/campaigns/c1/participants/p2/character/spells',
      '/campaigns/c1/participants/p2/character/features',
      '/campaigns/c1/participants/p2/character/rolls',
      '/campaigns/c1/participants/p2/character/rest'
    ])
    expect(request.mock.calls.every(call => call[2] === 'tok')).toBe(true)
  })

  it('item do catálogo com base envia baseCatalogItemId na rota do alvo', async () => {
    await useCharacterApi('p2').addItemFromCatalog(session, 'magic', 1, 'axe')
    const [path, init] = request.mock.calls[0]!
    expect(path).toBe('/campaigns/c1/participants/p2/character/items/from-catalog')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ catalogItemId: 'magic', quantity: 1, baseCatalogItemId: 'axe' })
  })

  it('item comum do catálogo não envia base', async () => {
    await useCharacterApi().addItemFromCatalog(session, 'sword')
    expect(JSON.parse(request.mock.calls[0]![1].body)).toEqual({ catalogItemId: 'sword', quantity: 1 })
  })

  it('o catálogo não muda com o alvo', async () => {
    await useCharacterApi('p2').listCatalogItems(session, { q: 'espada' } as never)
    expect(request.mock.calls[0]![0]).toBe('/campaigns/c1/catalog/items?q=espada')
  })
})
