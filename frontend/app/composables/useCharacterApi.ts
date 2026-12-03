import type { Session } from '~/types/campaign'
import type {
  CatalogItem, CatalogItemQuery, CatalogItemSummary, CatalogPage, CatalogSpell, CatalogSpellQuery, CatalogSpellSummary,
  Character, CharacterFeatureData, CharacterSheetData, CharacterSpellData, InventoryItemData, RestKind, SavedRollData,
  SaveCatalogItem, SaveCatalogSpell
} from '~/types/character'

/**
 * HTTP calls of the player's character sheet and the catalogs (spec 011, contracts/character-api.md).
 * Without `participantId` every sheet call goes to participants/me (the caller's own sheet). With it,
 * the same calls go to that participant's sheet: the master opening a player from the table
 * (2026-12-03). The server refuses the id to anyone but the campaign's master.
 */
export function useCharacterApi(participantId: string | null = null) {
  const { request } = useCompanionApi()
  const base = (session: Session) => `/campaigns/${session.campaignId}/participants/${participantId ?? 'me'}/character`
  const json = (method: string, body?: unknown): RequestInit => ({ method, body: body === undefined ? undefined : JSON.stringify(body) })
  const send = <T>(session: Session, path: string, init: RequestInit = {}) => request<T>(path, init, session.participantToken)

  function query(params: Record<string, unknown>) {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue
      search.set(key, String(value))
    }
    const text = search.toString()
    return text ? `?${text}` : ''
  }

  return {
    /**
     * The caller's character. By default the server creates an empty sheet on the first read; with
     * `ifExists` it answers 404 instead (FR-010: the combat profile only reads an existing sheet).
     */
    getCharacter: (session: Session, options: { ifExists?: boolean } = {}) =>
      send<Character>(session, `${base(session)}${options.ifExists ? '?ifExists=true' : ''}`),
    saveSheet: (session: Session, sheet: CharacterSheetData, version: string) =>
      send<Character>(session, base(session), json('PUT', { data: sheet, version })),

    addItem: (session: Session, item: InventoryItemData) => send<Character>(session, `${base(session)}/items`, json('POST', { data: item })),
    /** `baseCatalogItemId`: the mundane weapon or armor a generic magic item ("Arma +1") is built on. */
    addItemFromCatalog: (session: Session, catalogItemId: string, quantity = 1, baseCatalogItemId?: string) =>
      send<Character>(session, `${base(session)}/items/from-catalog`, json('POST', { catalogItemId, quantity, baseCatalogItemId })),
    saveItem: (session: Session, itemId: string, item: InventoryItemData, version: string) =>
      send<Character>(session, `${base(session)}/items/${itemId}`, json('PUT', { data: item, version })),
    equipItem: (session: Session, itemId: string, equipped: boolean) =>
      send<Character>(session, `${base(session)}/items/${itemId}/equip`, json('POST', { equipped })),
    removeItem: (session: Session, itemId: string) => send<Character>(session, `${base(session)}/items/${itemId}`, json('DELETE')),

    addSpell: (session: Session, spell: CharacterSpellData) => send<Character>(session, `${base(session)}/spells`, json('POST', { data: spell })),
    addSpellFromCatalog: (session: Session, catalogSpellId: string) =>
      send<Character>(session, `${base(session)}/spells/from-catalog`, json('POST', { catalogSpellId })),
    saveSpell: (session: Session, spellId: string, spell: CharacterSpellData) =>
      send<Character>(session, `${base(session)}/spells/${spellId}`, json('PUT', { data: spell })),
    removeSpell: (session: Session, spellId: string) => send<Character>(session, `${base(session)}/spells/${spellId}`, json('DELETE')),

    addRoll: (session: Session, roll: SavedRollData) => send<Character>(session, `${base(session)}/rolls`, json('POST', { data: roll })),
    saveRoll: (session: Session, rollId: string, roll: SavedRollData) =>
      send<Character>(session, `${base(session)}/rolls/${rollId}`, json('PUT', { data: roll })),
    duplicateRoll: (session: Session, rollId: string) => send<Character>(session, `${base(session)}/rolls/${rollId}/duplicate`, json('POST')),
    removeRoll: (session: Session, rollId: string) => send<Character>(session, `${base(session)}/rolls/${rollId}`, json('DELETE')),

    // Spec 013, US2: features with a use counter. The server owns the counter (deltas, not values).
    addFeature: (session: Session, feature: CharacterFeatureData) =>
      send<Character>(session, `${base(session)}/features`, json('POST', { data: feature })),
    saveFeature: (session: Session, featureId: string, feature: CharacterFeatureData) =>
      send<Character>(session, `${base(session)}/features/${featureId}`, json('PUT', { data: feature })),
    removeFeature: (session: Session, featureId: string) => send<Character>(session, `${base(session)}/features/${featureId}`, json('DELETE')),
    spendFeature: (session: Session, featureId: string, delta: number) =>
      send<Character>(session, `${base(session)}/features/${featureId}/uses`, json('POST', { delta })),
    restoreFeature: (session: Session, featureId: string) =>
      send<Character>(session, `${base(session)}/features/${featureId}/restore`, json('POST')),
    moveFeature: (session: Session, featureId: string, direction: -1 | 1) =>
      send<Character>(session, `${base(session)}/features/${featureId}/move`, json('POST', { direction })),
    rest: (session: Session, kind: RestKind) => send<Character>(session, `${base(session)}/rest`, json('POST', { kind })),

    listCatalogItems: (session: Session, params: CatalogItemQuery) =>
      send<CatalogPage<CatalogItemSummary>>(session, `/campaigns/${session.campaignId}/catalog/items${query({ ...params })}`),
    getCatalogItem: (session: Session, id: string) => send<CatalogItem>(session, `/campaigns/${session.campaignId}/catalog/items/${id}`),
    listCatalogSpells: (session: Session, params: CatalogSpellQuery) =>
      send<CatalogPage<CatalogSpellSummary>>(session, `/campaigns/${session.campaignId}/catalog/spells${query({ ...params })}`),
    getCatalogSpell: (session: Session, id: string) => send<CatalogSpell>(session, `/campaigns/${session.campaignId}/catalog/spells/${id}`),

    // Spec 013, US1: the master's campaign entries. Saving a global id creates (or updates) the table's copy;
    // deleting answers the restored original for an edited entry, nothing (204) for a custom one.
    createCatalogItem: (session: Session, item: SaveCatalogItem) =>
      send<CatalogItem>(session, `/campaigns/${session.campaignId}/catalog/items`, json('POST', item)),
    saveCatalogItem: (session: Session, id: string, item: SaveCatalogItem) =>
      send<CatalogItem>(session, `/campaigns/${session.campaignId}/catalog/items/${id}`, json('PUT', item)),
    deleteCatalogItem: (session: Session, id: string) =>
      send<CatalogItem | undefined>(session, `/campaigns/${session.campaignId}/catalog/items/${id}`, json('DELETE')),
    createCatalogSpell: (session: Session, spell: SaveCatalogSpell) =>
      send<CatalogSpell>(session, `/campaigns/${session.campaignId}/catalog/spells`, json('POST', spell)),
    saveCatalogSpell: (session: Session, id: string, spell: SaveCatalogSpell) =>
      send<CatalogSpell>(session, `/campaigns/${session.campaignId}/catalog/spells/${id}`, json('PUT', spell)),
    deleteCatalogSpell: (session: Session, id: string) =>
      send<CatalogSpell | undefined>(session, `/campaigns/${session.campaignId}/catalog/spells/${id}`, json('DELETE'))
  }
}
