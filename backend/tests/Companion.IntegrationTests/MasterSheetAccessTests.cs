using System.Net;
using Companion.Application.Characters;
using Companion.Application.Contracts;
using Companion.Domain.Characters;

namespace Companion.IntegrationTests;

/// <summary>
/// 2026-12-03: the master clicks a player at the table and sees and edits the whole sheet. The routes are
/// the participants/me ones under participants/{participantId}. Only the master of the same campaign may
/// name another participant, only a player, and a player never reaches someone else's sheet this way.
/// </summary>
public sealed class MasterSheetAccessTests(CompanionApiFactory factory) : CharacterTestBase(factory)
{
    private CompanionApiFactory Factory { get; } = factory;

    private static string Of(SessionResponse caller, Guid participantId) =>
        $"/api/campaigns/{caller.CampaignId}/participants/{participantId}/character";

    [Fact]
    public async Task Master_reads_the_players_whole_sheet_and_looking_with_ifExists_never_creates_one()
    {
        var (master, player) = await Table();

        var missing = await Send(HttpMethod.Get, $"{Of(master, player.ParticipantId)}?ifExists=true", master);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Contains(CharacterService.NoSheetYet, await missing.Content.ReadAsStringAsync());

        var own = await AddItem(player, Weapon("Espada de Loren"));
        own = await SaveSheet(player, own, sheet => sheet with { CharacterName = "Loren", Level = 3 });

        var seen = await Ok(HttpMethod.Get, $"{Of(master, player.ParticipantId)}?ifExists=true", master);
        Assert.Equal(player.ParticipantId, seen.ParticipantId);
        Assert.Equal("Loren", seen.Sheet.CharacterName);
        Assert.Equal(3, seen.Sheet.Level);
        Assert.Equal("Espada de Loren", Assert.Single(seen.Items).Data.Name);
        Assert.Equal(own.Version, seen.Version);
    }

    [Fact]
    public async Task Master_edits_sheet_items_spells_features_and_rolls_and_the_player_sees_every_change()
    {
        var (master, player) = await Table();
        var path = Of(master, player.ParticipantId);
        var start = await Ok(HttpMethod.Get, path, master);

        var edited = await Ok(HttpMethod.Put, path, master, new SaveSheetRequest(
            start.Sheet with { CharacterName = "Renomeado pelo mestre", BaseMaxHitPoints = 30, CurrentHitPoints = 12 }, start.Version));
        Assert.Equal(12, edited.Sheet.CurrentHitPoints);

        var withItem = await Ok(HttpMethod.Post, $"{path}/items", master, new SaveItemRequest(Weapon("Presente do mestre"), null));
        var itemId = Assert.Single(withItem.Items).Id;
        await Ok(HttpMethod.Post, $"{path}/items/{itemId}/equip", master, new EquipItemRequest(true));
        await Ok(HttpMethod.Post, $"{path}/spells", master, new SaveSpellRequest(
            new CharacterSpellData("Bênção do mestre", 1, null, null, null, null, null, false, false, null, SpellAttackKind.None, null, null, null, false)));
        await Ok(HttpMethod.Post, $"{path}/features", master, new SaveFeatureRequest(
            new CharacterFeatureData("Dom do mestre", "Mestre", "Concedido em jogo.", 2, 2, FeatureRecovery.LongRest)));
        await Ok(HttpMethod.Post, $"{path}/rolls", master, new SaveRollRequest(new SavedRollData("Golpe", "lucide:sword", RollKind.Attack,
            new Dictionary<string, int> { ["d20"] = 1 }, null, null, null, itemId, null, [], AdvantageMode.None, 1)));

        var mine = await Get(player);
        Assert.Equal("Renomeado pelo mestre", mine.Sheet.CharacterName);
        Assert.Equal(12, mine.Sheet.CurrentHitPoints);
        Assert.True(Assert.Single(mine.Items).Data.Equipped);
        Assert.Equal("Bênção do mestre", Assert.Single(mine.Spells).Data.Name);
        Assert.Equal("Dom do mestre", Assert.Single(mine.Features).Data.Name);
        Assert.Equal("Golpe", Assert.Single(mine.SavedRolls).Data.Name);

        // The player then edits on top of the master's version: no false conflict between the two.
        var back = await SaveSheet(player, mine, sheet => sheet with { CurrentHitPoints = 20 });
        Assert.Equal(20, back.Sheet.CurrentHitPoints);
    }

    [Fact]
    public async Task Creating_a_sheet_announces_CharacterChanged_and_looking_announces_nothing()
    {
        var (master, player) = await Table();
        var path = Of(master, player.ParticipantId);
        int Changes() => Factory.Notifications.For(master.CampaignId).Count(x => x.Type == CharacterService.ChangedEvent);

        await Send(HttpMethod.Get, $"{path}?ifExists=true", master);
        Assert.Equal(0, Changes());

        await Ok(HttpMethod.Get, path, master);
        Assert.Equal(1, Changes());

        // Reading an existing sheet is not a change.
        await Ok(HttpMethod.Get, path, master);
        await Get(player);
        Assert.Equal(1, Changes());
    }

    [Fact]
    public async Task A_master_save_with_a_version_the_player_already_replaced_is_a_conflict()
    {
        var (master, player) = await Table();
        var path = Of(master, player.ParticipantId);
        var seenByMaster = await Ok(HttpMethod.Get, path, master);
        await SaveSheet(player, await Get(player), sheet => sheet with { CharacterName = "Do jogador" });

        var stale = await Send(HttpMethod.Put, path, master, new SaveSheetRequest(seenByMaster.Sheet with { CharacterName = "Do mestre" }, seenByMaster.Version));

        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.Equal("Do jogador", (await Get(player)).Sheet.CharacterName);
    }

    [Fact]
    public async Task The_master_editing_hit_points_moves_the_table_hp_bar_too()
    {
        var (master, player) = await Table();
        var path = Of(master, player.ParticipantId);
        var start = await Ok(HttpMethod.Get, path, master);

        await Ok(HttpMethod.Put, path, master, new SaveSheetRequest(start.Sheet with { BaseMaxHitPoints = 40, CurrentHitPoints = 7 }, start.Version));

        var state = await Client.SendAsync(Authorized(HttpMethod.Get, $"/api/campaigns/{master.CampaignId}/snapshot", master));
        var body = await state.Content.ReadAsStringAsync();
        Assert.True(state.IsSuccessStatusCode, body);
        var participant = System.Text.Json.JsonDocument.Parse(body).RootElement.GetProperty("participants").EnumerateArray()
            .Single(x => x.GetProperty("id").GetGuid() == player.ParticipantId);
        Assert.Equal(7, participant.GetProperty("currentHitPoints").GetInt32());
        Assert.Equal(40, participant.GetProperty("maxHitPoints").GetInt32());
    }

    [Fact]
    public async Task A_player_naming_another_players_id_is_refused_everywhere_and_changes_nothing()
    {
        var master = await CreateCampaign(Suffix());
        var victim = await Join(master.PlayerCode, $"Vítima {Suffix()}");
        var attacker = await Join(master.PlayerCode, $"Atacante {Suffix()}");
        var before = await AddItem(victim, Weapon("Espada da vítima"));

        foreach (var (method, path, body) in AllRoutes(Of(attacker, victim.ParticipantId), before))
        {
            var response = await Send(method, path, attacker, body);
            Assert.True(response.StatusCode == HttpStatusCode.Forbidden, $"{method} {path} devolveu {(int)response.StatusCode}");
            Assert.Contains(CharacterService.OnlyMasterOpensOthers, await response.Content.ReadAsStringAsync());
        }

        var after = await Get(victim);
        Assert.Equal(before.Version, after.Version);
        Assert.Equal("Espada da vítima", Assert.Single(after.Items).Data.Name);
    }

    [Fact]
    public async Task A_player_naming_their_own_id_gets_their_own_sheet()
    {
        var (_, player) = await Table();
        var own = await AddItem(player, Weapon("Minha"));

        var byId = await Ok(HttpMethod.Get, Of(player, player.ParticipantId), player);

        Assert.Equal(own.Version, byId.Version);
        Assert.Equal("Minha", Assert.Single(byId.Items).Data.Name);
    }

    [Fact]
    public async Task The_master_cannot_open_a_master_nor_a_player_of_another_campaign()
    {
        var (master, _) = await Table();
        var (otherMaster, outsider) = await Table();

        var self = await Send(HttpMethod.Get, Of(master, master.ParticipantId), master);
        Assert.Equal(HttpStatusCode.Forbidden, self.StatusCode);
        Assert.Contains(CharacterService.OnlyPlayersHaveSheets, await self.Content.ReadAsStringAsync());

        // The other table's player, named from this master's own campaign: as if it did not exist.
        var foreign = await Send(HttpMethod.Get, Of(master, outsider.ParticipantId), master);
        Assert.Equal(HttpStatusCode.NotFound, foreign.StatusCode);
        Assert.Contains(CharacterService.PlayerNotFound, await foreign.Content.ReadAsStringAsync());

        // This master's session against the other campaign's route: the session is not of that table.
        var crossed = await Send(HttpMethod.Get, Of(otherMaster, outsider.ParticipantId), master);
        Assert.Equal(HttpStatusCode.Unauthorized, crossed.StatusCode);

        var unknown = await Send(HttpMethod.Get, Of(master, Guid.NewGuid()), master);
        Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
    }

    [Fact]
    public async Task Without_a_session_the_named_route_is_unauthorized()
    {
        var (master, player) = await Table();
        var anonymous = master with { ParticipantToken = string.Empty };

        var response = await Send(HttpMethod.Get, Of(master, player.ParticipantId), anonymous);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    private static IEnumerable<(HttpMethod Method, string Path, object? Body)> AllRoutes(string path, CharacterDto victim)
    {
        var itemId = victim.Items.Single().Id;
        yield return (HttpMethod.Get, path, null);
        yield return (HttpMethod.Put, path, new SaveSheetRequest(CharacterSheetData.Default, victim.Version));
        yield return (HttpMethod.Post, $"{path}/items", new SaveItemRequest(Weapon("X"), null));
        yield return (HttpMethod.Put, $"{path}/items/{itemId}", new SaveItemRequest(Weapon("Roubada"), null));
        yield return (HttpMethod.Post, $"{path}/items/{itemId}/equip", new EquipItemRequest(true));
        yield return (HttpMethod.Delete, $"{path}/items/{itemId}", null);
        yield return (HttpMethod.Post, $"{path}/spells", new SaveSpellRequest(
            new CharacterSpellData("X", 0, null, null, null, null, null, false, false, null, SpellAttackKind.None, null, null, null, false)));
        yield return (HttpMethod.Post, $"{path}/items/from-catalog", new AddFromCatalogRequest(Guid.NewGuid(), 1));
        yield return (HttpMethod.Post, $"{path}/spells/from-catalog", new AddSpellFromCatalogRequest(Guid.NewGuid()));
        // Ids of the victim's objects do not matter: the owner check runs before any lookup.
        var any = Guid.NewGuid();
        yield return (HttpMethod.Put, $"{path}/spells/{any}", new SaveSpellRequest(
            new CharacterSpellData("X", 0, null, null, null, null, null, false, false, null, SpellAttackKind.None, null, null, null, false)));
        yield return (HttpMethod.Delete, $"{path}/spells/{any}", null);
        var roll = new SavedRollData("X", "lucide:sword", RollKind.Attack, new Dictionary<string, int> { ["d20"] = 1 }, null, null, null, itemId, null, [], AdvantageMode.None, 1);
        yield return (HttpMethod.Post, $"{path}/rolls", new SaveRollRequest(roll));
        yield return (HttpMethod.Put, $"{path}/rolls/{any}", new SaveRollRequest(roll));
        yield return (HttpMethod.Post, $"{path}/rolls/{any}/duplicate", null);
        yield return (HttpMethod.Delete, $"{path}/rolls/{any}", null);
        yield return (HttpMethod.Post, $"{path}/features", new SaveFeatureRequest(new CharacterFeatureData("X", null, null, null, 0, FeatureRecovery.None)));
        yield return (HttpMethod.Put, $"{path}/features/{any}", new SaveFeatureRequest(new CharacterFeatureData("X", null, null, null, 0, FeatureRecovery.None)));
        yield return (HttpMethod.Delete, $"{path}/features/{any}", null);
        yield return (HttpMethod.Post, $"{path}/features/{any}/uses", new FeatureUsesRequest(-1));
        yield return (HttpMethod.Post, $"{path}/features/{any}/restore", null);
        yield return (HttpMethod.Post, $"{path}/features/{any}/move", new MoveFeatureRequest(1));
        yield return (HttpMethod.Post, $"{path}/rest", new RestRequest(RestKind.Long));
    }

    private static HttpRequestMessage Authorized(HttpMethod method, string path, SessionResponse session)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Add("X-Participant-Token", session.ParticipantToken);
        return request;
    }
}
