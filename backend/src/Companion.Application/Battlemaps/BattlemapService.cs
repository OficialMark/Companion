using Companion.Application.Catalog;
using Companion.Application.Creatures;
using Companion.Application.Campaigns;
using Companion.Application.Contracts;
using Companion.Domain.Models;

namespace Companion.Application.Battlemaps;

public sealed record BattlemapConfigurationResult(ReplaceBattlemapResultDto Result, bool Created);

public sealed class BattlemapService(
    ICompanionDbContext db,
    ParticipantAuthorization authorization,
    ICampaignNotifier notifier,
    TimeProvider timeProvider)
{
    public Task<BattlemapSnapshotDto> GetAsync(
        Guid campaignId,
        Guid encounterId,
        string token,
        CancellationToken cancellationToken)
    {
        var observer = authorization.Require(campaignId, token);
        var encounter = RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounter.Id)
            ?? throw new AppException(AppErrorKind.NotFound, "O encontro ainda não possui battlemap.");
        return Task.FromResult(ToSnapshot(campaignId, battlemap, observer));
    }

    public Task<BattlemapImageDto> GetImageAsync(
        Guid campaignId,
        Guid encounterId,
        Guid revision,
        string token,
        CancellationToken cancellationToken)
    {
        authorization.Require(campaignId, token);
        RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x =>
                x.EncounterId == encounterId && x.ImageRevision == revision)
            ?? throw new AppException(AppErrorKind.NotFound, "A imagem solicitada não está mais disponível.");
        return Task.FromResult(new BattlemapImageDto(
            battlemap.ImageContent, battlemap.ImageMediaType, battlemap.ImageFileName, battlemap.ImageRevision));
    }

    public async Task<BattlemapConfigurationResult> ConfigureAsync(
        Guid campaignId,
        Guid encounterId,
        string token,
        ConfigureBattlemapRequest request,
        CancellationToken cancellationToken)
    {
        var master = authorization.Require(campaignId, token, masterOnly: true);
        RequireEncounter(campaignId, encounterId);
        ValidateImage(request.ImageContent, request.ImageMediaType);
        var now = timeProvider.GetUtcNow();
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounterId);
        var created = battlemap is null;
        var returnedToReserve = new List<Guid>();

        try
        {
            if (battlemap is null)
            {
                if (!string.IsNullOrWhiteSpace(request.ExpectedRevision))
                    throw new AppException(AppErrorKind.Conflict, "O battlemap mudou. Atualize a mesa.");
                battlemap = new Battlemap(
                    Guid.NewGuid(),
                    encounterId,
                    request.ImageContent,
                    request.ImageMediaType,
                    request.ImageFileName,
                    request.Columns,
                    request.Rows,
                    request.IsGridVisible,
                    now);
                db.Add(battlemap);
            }
            else
            {
                EnsureRevision(request.ExpectedRevision, battlemap.Version, "O battlemap mudou. Atualize a mesa.");
                battlemap.Replace(
                    request.ImageContent,
                    request.ImageMediaType,
                    request.ImageFileName,
                    request.Columns,
                    request.Rows,
                    request.IsGridVisible,
                    now);
                var outside = db.BattlemapTokenPositions
                    .Where(x => x.BattlemapId == battlemap.Id)
                    .AsEnumerable()
                    .Where(x => !battlemap.Contains(x.Column, x.Row))
                    .ToArray();
                foreach (var position in outside)
                {
                    returnedToReserve.Add(position.ParticipantId ?? position.CombatantId ?? position.MarkerId!.Value);
                    db.Remove(position);
                }
                foreach (var area in db.AttackAreas.Where(x => x.BattlemapId == battlemap.Id).ToArray())
                    db.Remove(area);
            }
        }
        catch (Exception exception) when (exception is ArgumentException or ArgumentOutOfRangeException)
        {
            throw new AppException(AppErrorKind.Validation, exception.Message);
        }

        if (request.HasFogMask)
        {
            // Same transaction as the image: the first snapshot anyone can read is already fogged.
            try { battlemap.SetFog(DecodeFogMask(request.FogMask)); }
            catch (ArgumentException exception) { throw new AppException(AppErrorKind.Validation, exception.Message); }
        }

        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, master);
        await notifier.BattlemapInvalidatedAsync(
            campaignId, encounterId, snapshot.Revision, cancellationToken);
        var visibleTokenIds = snapshot.Tokens.Select(x => x.ParticipantId).ToHashSet();
        return new BattlemapConfigurationResult(
            new ReplaceBattlemapResultDto(snapshot, returnedToReserve.Where(visibleTokenIds.Contains).ToArray()), created);
    }

    public async Task<BattlemapSnapshotDto> MoveAsync(
        Guid campaignId,
        Guid encounterId,
        Guid tokenId,
        string token,
        MoveBattlemapTokenRequest request,
        CancellationToken cancellationToken)
    {
        var actor = authorization.Require(campaignId, token);
        var encounter = RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounterId)
            ?? throw new AppException(AppErrorKind.NotFound, "O encontro ainda não possui battlemap.");
        var (participant, combatant, marker) = ResolveToken(campaignId, encounter.Id, battlemap.Id, tokenId);
        if (participant is null && combatant is null && marker is null)
            throw new AppException(AppErrorKind.NotFound, "O pino não foi encontrado.");
        if (!CanControl(actor, participant, marker))
            throw new AppException(AppErrorKind.Forbidden, "Você só pode mover o próprio token.");

        if (request.Column.HasValue != request.Row.HasValue)
            throw new AppException(AppErrorKind.Validation, "Informe coluna e linha juntas ou remova ambas.");
        if (request.Column.HasValue)
        {
            try { battlemap.ValidateCoordinate(request.Column.Value, request.Row!.Value); }
            catch (ArgumentOutOfRangeException exception) { throw new AppException(AppErrorKind.Validation, exception.Message); }
        }

        var position = participant is not null
            ? db.BattlemapTokenPositions.SingleOrDefault(x =>
                x.BattlemapId == battlemap.Id && x.ParticipantId == tokenId)
            : combatant is not null
                ? db.BattlemapTokenPositions.SingleOrDefault(x =>
                    x.BattlemapId == battlemap.Id && x.CombatantId == tokenId)
                : db.BattlemapTokenPositions.SingleOrDefault(x =>
                    x.BattlemapId == battlemap.Id && x.MarkerId == tokenId);
        var now = timeProvider.GetUtcNow();
        if (!request.Column.HasValue)
        {
            if (position is not null)
            {
                EnsureRevision(request.ExpectedPositionVersion, position.Version, "A posição do pino mudou. Atualize o mapa.");
                db.Remove(position);
                if (combatant is not null) db.MarkModified(combatant);
                await db.SaveChangesAsync(cancellationToken);
                var reserveSnapshot = ToSnapshot(campaignId, battlemap, actor);
                await notifier.BattlemapInvalidatedAsync(campaignId, encounterId, reserveSnapshot.Revision, cancellationToken);
                return reserveSnapshot;
            }
            return ToSnapshot(campaignId, battlemap, actor);
        }
        if (position is null)
        {
            if (!string.IsNullOrWhiteSpace(request.ExpectedPositionVersion))
                throw new AppException(AppErrorKind.Conflict, "A posição do pino mudou. Atualize o mapa.");
            position = participant is not null
                ? new BattlemapTokenPosition(Guid.NewGuid(), battlemap.Id, tokenId, request.Column.Value, request.Row!.Value, now)
                : combatant is not null
                    ? BattlemapTokenPosition.ForCombatant(Guid.NewGuid(), battlemap.Id, tokenId, request.Column.Value, request.Row!.Value, now)
                    : BattlemapTokenPosition.ForMarker(Guid.NewGuid(), battlemap.Id, tokenId, request.Column.Value, request.Row!.Value, now);
            db.Add(position);
        }
        else
        {
            EnsureRevision(
                request.ExpectedPositionVersion,
                position.Version,
                "A posição do pino mudou. Atualize o mapa.");
            position.Move(request.Column.Value, request.Row!.Value, now);
        }

        if (combatant is not null) db.MarkModified(combatant);
        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, actor);
        await notifier.BattlemapInvalidatedAsync(
            campaignId, encounterId, snapshot.Revision, cancellationToken);
        return snapshot;
    }
    public async Task<BattlemapSnapshotDto> SetAttackAreaAsync(
        Guid campaignId,
        Guid encounterId,
        Guid tokenId,
        string token,
        SetAttackAreaRequest request,
        CancellationToken cancellationToken)
    {
        var (encounter, battlemap, participant, combatant, marker, actor) = ResolveTokenForMutation(campaignId, encounterId, tokenId, token);

        if (!Enum.TryParse<AttackAreaShape>(request.Shape, ignoreCase: true, out var shape))
            throw new AppException(AppErrorKind.Validation, "Formato de área inválido.");

        var now = timeProvider.GetUtcNow();
        var existing = participant is not null
            ? db.AttackAreas.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.ParticipantId == tokenId)
            : combatant is not null
                ? db.AttackAreas.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.CombatantId == tokenId)
                : db.AttackAreas.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.MarkerId == tokenId);

        try
        {
            if (existing is null)
            {
                var area = participant is not null
                    ? AttackArea.ForParticipant(Guid.NewGuid(), battlemap.Id, tokenId, shape, request.Radius, request.Width, request.DirectionDegrees, now)
                    : combatant is not null
                        ? AttackArea.ForCombatant(Guid.NewGuid(), battlemap.Id, tokenId, shape, request.Radius, request.Width, request.DirectionDegrees, now)
                        : AttackArea.ForMarker(Guid.NewGuid(), battlemap.Id, tokenId, shape, request.Radius, request.Width, request.DirectionDegrees, now);
                db.Add(area);
            }
            else
            {
                existing.Update(shape, request.Radius, request.Width, request.DirectionDegrees, now);
            }
        }
        catch (Exception exception) when (exception is ArgumentException or ArgumentOutOfRangeException)
        {
            throw new AppException(AppErrorKind.Validation, exception.Message);
        }

        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, actor);
        await notifier.BattlemapInvalidatedAsync(campaignId, encounter.Id, snapshot.Revision, cancellationToken);
        return snapshot;
    }

    public async Task<BattlemapSnapshotDto> RemoveAttackAreaAsync(
        Guid campaignId,
        Guid encounterId,
        Guid tokenId,
        string token,
        CancellationToken cancellationToken)
    {
        var (encounter, battlemap, participant, combatant, _, actor) = ResolveTokenForMutation(campaignId, encounterId, tokenId, token);

        var existing = participant is not null
            ? db.AttackAreas.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.ParticipantId == tokenId)
            : combatant is not null
                ? db.AttackAreas.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.CombatantId == tokenId)
                : db.AttackAreas.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.MarkerId == tokenId);
        if (existing is null) return ToSnapshot(campaignId, battlemap, actor);

        db.Remove(existing);
        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, actor);
        await notifier.BattlemapInvalidatedAsync(campaignId, encounter.Id, snapshot.Revision, cancellationToken);
        return snapshot;
    }

    public async Task<BattlemapSnapshotDto> SetTokenAppearanceAsync(
        Guid campaignId,
        Guid encounterId,
        Guid tokenId,
        string token,
        SetTokenAppearanceRequest request,
        CancellationToken cancellationToken)
    {
        var (encounter, battlemap, participant, combatant, marker, actor) = ResolveTokenForMutation(campaignId, encounterId, tokenId, token);

        var conditions = (request.StatusConditions ?? []).Select(name =>
            Enum.TryParse<StatusCondition>(name, ignoreCase: true, out var parsed)
                ? parsed
                : throw new AppException(AppErrorKind.Validation, $"Condição de status inválida: {name}.")).ToList();

        var existing = participant is not null
            ? db.TokenAppearances.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.ParticipantId == tokenId)
            : combatant is not null
                ? db.TokenAppearances.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.CombatantId == tokenId)
                : db.TokenAppearances.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.MarkerId == tokenId);

        try
        {
            var appearance = existing ?? (participant is not null
                ? BattlemapTokenAppearance.ForParticipant(Guid.NewGuid(), battlemap.Id, tokenId)
                : combatant is not null
                    ? BattlemapTokenAppearance.ForCombatant(Guid.NewGuid(), battlemap.Id, tokenId)
                    : BattlemapTokenAppearance.ForMarker(Guid.NewGuid(), battlemap.Id, tokenId));
            appearance.SetFootprintSize(request.FootprintSize);
            appearance.SetStatusConditions(conditions);
            if (existing is null) db.Add(appearance);
        }
        catch (ArgumentOutOfRangeException exception)
        {
            throw new AppException(AppErrorKind.Validation, exception.Message);
        }

        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, actor);
        await notifier.BattlemapInvalidatedAsync(campaignId, encounter.Id, snapshot.Revision, cancellationToken);
        return snapshot;
    }

    public async Task<BattlemapSnapshotDto> SetFogAsync(
        Guid campaignId,
        Guid encounterId,
        string token,
        SetFogRequest request,
        CancellationToken cancellationToken)
    {
        var master = authorization.Require(campaignId, token, masterOnly: true);
        var encounter = RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounter.Id)
            ?? throw new AppException(AppErrorKind.NotFound, "O encontro ainda não possui battlemap.");

        var mask = DecodeFogMask(request.Mask);
        try { battlemap.SetFog(mask); }
        catch (ArgumentException exception) { throw new AppException(AppErrorKind.Validation, exception.Message); }

        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, master);
        await notifier.BattlemapInvalidatedAsync(campaignId, encounter.Id, snapshot.Revision, cancellationToken);
        return snapshot;
    }

    /// <summary>Remembers the last roll setup for a token on this map (spec 008, US5).</summary>
    public async Task<BattlemapSnapshotDto> SetRollPresetAsync(
        Guid campaignId,
        Guid encounterId,
        Guid tokenId,
        string token,
        SetRollPresetRequest request,
        CancellationToken cancellationToken)
    {
        var (_, battlemap, participant, combatant, _, actor) = ResolveTokenForMutation(campaignId, encounterId, tokenId, token);
        var appearance = participant is not null
            ? db.TokenAppearances.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.ParticipantId == tokenId)
            : combatant is not null
                ? db.TokenAppearances.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.CombatantId == tokenId)
                : db.TokenAppearances.SingleOrDefault(x => x.BattlemapId == battlemap.Id && x.MarkerId == tokenId);
        if (appearance is null)
        {
            appearance = participant is not null
                ? BattlemapTokenAppearance.ForParticipant(Guid.NewGuid(), battlemap.Id, tokenId)
                : combatant is not null
                    ? NewCreatureAppearance(battlemap.Id, combatant)
                    : BattlemapTokenAppearance.ForMarker(Guid.NewGuid(), battlemap.Id, tokenId);
            db.Add(appearance);
        }
        var ability = string.IsNullOrWhiteSpace(request.Ability) ? null : request.Ability.Trim().ToLowerInvariant();
        try { appearance.SetRollPreset(request.Count, request.Die, ability, request.Bonus); }
        catch (ArgumentOutOfRangeException exception) { throw new AppException(AppErrorKind.Validation, exception.Message); }
        // Private to whoever rolls: no broadcast, nobody else's board changes.
        await db.SaveChangesAsync(cancellationToken);
        return ToSnapshot(campaignId, battlemap, actor);
    }

    public async Task<BattlemapSnapshotDto> CreateMarkerAsync(
        Guid campaignId,
        Guid encounterId,
        string token,
        CreateMarkerRequest request,
        CancellationToken cancellationToken)
    {
        var actor = authorization.Require(campaignId, token);
        var encounter = RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounterId)
            ?? throw new AppException(AppErrorKind.NotFound, "O encontro ainda não possui battlemap.");

        if (request.CreatureId is not null && request.ItemId is not null)
            throw new AppException(AppErrorKind.Validation, "Escolha uma criatura ou um item, não os dois.");

        var label = request.Label;
        CreatureSize? size = null;
        if (request.CreatureId is { } creatureId)
        {
            var creature = TokenCreature(campaignId, actor, creatureId);
            label = string.IsNullOrWhiteSpace(label) ? BattlemapMarker.LabelFrom(creature.Name) : label;
            size = creature.Size;
        }
        else if (request.ItemId is { } itemId)
        {
            var item = CatalogScope.ResolveItem(db, campaignId, itemId);
            label = string.IsNullOrWhiteSpace(label) ? BattlemapMarker.LabelFrom(item.Name) : label;
        }

        BattlemapMarker marker;
        try
        {
            marker = new BattlemapMarker(Guid.NewGuid(), battlemap.Id, actor.Id, label ?? string.Empty, timeProvider.GetUtcNow(),
                request.CreatureId, request.ItemId);
        }
        catch (ArgumentException exception)
        {
            throw new AppException(AppErrorKind.Validation, exception.Message);
        }
        db.Add(marker);
        if (Footprint(size) > 1)
        {
            // A compendium creature enters at its sheet size (Large 2x2...), like a combatant does.
            var appearance = BattlemapTokenAppearance.ForMarker(Guid.NewGuid(), battlemap.Id, marker.Id);
            appearance.SetFootprintSize(Footprint(size));
            db.Add(appearance);
        }

        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, actor);
        await notifier.BattlemapInvalidatedAsync(campaignId, encounter.Id, snapshot.Revision, cancellationToken);
        return snapshot;
    }

    public async Task<BattlemapSnapshotDto> RemoveMarkerAsync(
        Guid campaignId,
        Guid encounterId,
        Guid markerId,
        string token,
        CancellationToken cancellationToken)
    {
        var actor = authorization.Require(campaignId, token);
        var encounter = RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounterId)
            ?? throw new AppException(AppErrorKind.NotFound, "O encontro ainda não possui battlemap.");
        var marker = db.BattlemapMarkers.SingleOrDefault(x => x.Id == markerId && x.BattlemapId == battlemap.Id)
            ?? throw new AppException(AppErrorKind.NotFound, "O token representativo não foi encontrado.");
        if (actor.Role != ParticipantRole.Master && marker.OwnerParticipantId != actor.Id)
            throw new AppException(AppErrorKind.Forbidden, "Você só pode remover um token representativo próprio.");

        DeleteMarker(marker);
        return await SaveTokenRemovalAsync(campaignId, encounter.Id, battlemap, actor, cancellationToken);
    }

    public async Task<BattlemapSnapshotDto> RemoveReserveTokenAsync(
        Guid campaignId, Guid encounterId, Guid tokenId, string token, CancellationToken cancellationToken)
    {
        var actor = authorization.Require(campaignId, token);
        var encounter = RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounterId)
            ?? throw new AppException(AppErrorKind.NotFound, "O encontro ainda não possui battlemap.");
        var (participant, combatant, marker) = ResolveToken(campaignId, encounter.Id, battlemap.Id, tokenId);
        if (participant is not null)
            throw new AppException(AppErrorKind.Forbidden, "O token de jogador acompanha a visibilidade do participante.");
        if (combatant is null && marker is null)
            throw new AppException(AppErrorKind.NotFound, "O token não foi encontrado.");
        if (!CanControl(actor, participant, marker))
            throw new AppException(AppErrorKind.Forbidden, "Você só pode remover tokens que colocou.");

        var isOnMap = marker is not null
            ? db.BattlemapTokenPositions.Any(x => x.BattlemapId == battlemap.Id && x.MarkerId == tokenId)
            : db.BattlemapTokenPositions.Any(x => x.BattlemapId == battlemap.Id && x.CombatantId == tokenId);
        if (isOnMap)
            throw new AppException(AppErrorKind.Conflict, "Esse token já está no mapa. Atualize a reserva.");

        if (marker is not null) DeleteMarker(marker);
        else combatant!.RemoveBattlemapToken();

        return await SaveTokenRemovalAsync(campaignId, encounter.Id, battlemap, actor, cancellationToken);
    }

    private void DeleteMarker(BattlemapMarker marker)
    {
        var markerId = marker.Id;
        foreach (var position in db.BattlemapTokenPositions.Where(x => x.MarkerId == markerId).ToArray()) db.Remove(position);
        foreach (var area in db.AttackAreas.Where(x => x.MarkerId == markerId).ToArray()) db.Remove(area);
        foreach (var appearance in db.TokenAppearances.Where(x => x.MarkerId == markerId).ToArray()) db.Remove(appearance);
        db.Remove(marker);
    }

    private async Task<BattlemapSnapshotDto> SaveTokenRemovalAsync(
        Guid campaignId, Guid encounterId, Battlemap battlemap, Participant actor, CancellationToken cancellationToken)
    {
        await db.SaveChangesAsync(cancellationToken);
        var snapshot = ToSnapshot(campaignId, battlemap, actor);
        await notifier.BattlemapInvalidatedAsync(campaignId, encounterId, snapshot.Revision, cancellationToken);
        return snapshot;
    }

    private (Encounter Encounter, Battlemap Battlemap, Participant? Participant, Combatant? Combatant, BattlemapMarker? Marker, Participant Actor) ResolveTokenForMutation(
        Guid campaignId, Guid encounterId, Guid tokenId, string token)
    {
        var actor = authorization.Require(campaignId, token);
        var encounter = RequireEncounter(campaignId, encounterId);
        var battlemap = db.Battlemaps.SingleOrDefault(x => x.EncounterId == encounterId)
            ?? throw new AppException(AppErrorKind.NotFound, "O encontro ainda não possui battlemap.");
        var (participant, combatant, marker) = ResolveToken(campaignId, encounter.Id, battlemap.Id, tokenId);
        if (participant is null && combatant is null && marker is null)
            throw new AppException(AppErrorKind.NotFound, "O pino não foi encontrado.");
        if (!CanControl(actor, participant, marker))
            throw new AppException(AppErrorKind.Forbidden, "Você só pode configurar o próprio token.");

        return (encounter, battlemap, participant, combatant, marker, actor);
    }

    private (Participant? Participant, Combatant? Combatant, BattlemapMarker? Marker) ResolveToken(
        Guid campaignId, Guid encounterId, Guid battlemapId, Guid tokenId)
    {
        var participant = db.Participants.SingleOrDefault(x =>
            x.CampaignId == campaignId && x.Id == tokenId && x.Role == ParticipantRole.Player && !x.IsHiddenFromPanel);
        if (participant is not null) return (participant, null, null);
        var combatant = db.Combatants.SingleOrDefault(x => x.EncounterId == encounterId && x.Id == tokenId
            && x.ParticipantId == null && !x.IsBattlemapTokenRemoved);
        if (combatant is not null) return (null, combatant, null);
        var marker = db.BattlemapMarkers.SingleOrDefault(x => x.Id == tokenId && x.BattlemapId == battlemapId);
        return (null, null, marker);
    }

    private static bool CanControl(Participant actor, Participant? participant, BattlemapMarker? marker)
    {
        if (actor.Role == ParticipantRole.Master) return true;
        if (participant is not null) return participant.Id == actor.Id;
        if (marker is not null) return marker.OwnerParticipantId == actor.Id;
        return false;
    }

    /// <summary>
    /// The creature a participant may turn into a token (spec 016): players see the public compendium
    /// only, so the master's own creatures (and edits) never leak through the picker; the master may use
    /// any creature of the campaign.
    /// </summary>
    private Creature TokenCreature(Guid campaignId, Participant actor, Guid creatureId)
    {
        var isMaster = actor.Role == ParticipantRole.Master;
        return db.Creatures.SingleOrDefault(x => x.Id == creatureId &&
                   ((x.CampaignId == null && !x.IsRemovedFromCompendium) || (isMaster && x.CampaignId == campaignId)))
               ?? throw new AppException(AppErrorKind.NotFound, "Criatura não encontrada no compêndio.");
    }

    private Encounter RequireEncounter(Guid campaignId, Guid encounterId) =>
        db.Encounters.SingleOrDefault(x => x.Id == encounterId && x.CampaignId == campaignId)
        ?? throw new AppException(AppErrorKind.NotFound, "Encontro não encontrado.");

    private BattlemapSnapshotDto ToSnapshot(Guid campaignId, Battlemap battlemap, Participant observer)
    {
        // Roll presets are private to whoever can roll for the token (spec 008).
        var isMaster = observer.Role == ParticipantRole.Master;
        var positions = db.BattlemapTokenPositions
            .Where(x => x.BattlemapId == battlemap.Id)
            .ToArray();
        var playerPositions = positions.Where(x => x.ParticipantId.HasValue)
            .ToDictionary(x => x.ParticipantId!.Value);
        var creaturePositions = positions.Where(x => x.CombatantId.HasValue)
            .ToDictionary(x => x.CombatantId!.Value);
        var markerPositions = positions.Where(x => x.MarkerId.HasValue)
            .ToDictionary(x => x.MarkerId!.Value);
        var areas = db.AttackAreas
            .Where(x => x.BattlemapId == battlemap.Id)
            .ToArray();
        var playerAreas = areas.Where(x => x.ParticipantId.HasValue)
            .ToDictionary(x => x.ParticipantId!.Value);
        var creatureAreas = areas.Where(x => x.CombatantId.HasValue)
            .ToDictionary(x => x.CombatantId!.Value);
        var markerAreas = areas.Where(x => x.MarkerId.HasValue)
            .ToDictionary(x => x.MarkerId!.Value);
        var appearances = db.TokenAppearances
            .Where(x => x.BattlemapId == battlemap.Id)
            .ToArray();
        var playerAppearances = appearances.Where(x => x.ParticipantId.HasValue)
            .ToDictionary(x => x.ParticipantId!.Value);
        var creatureAppearances = appearances.Where(x => x.CombatantId.HasValue)
            .ToDictionary(x => x.CombatantId!.Value);
        var markerAppearances = appearances.Where(x => x.MarkerId.HasValue)
            .ToDictionary(x => x.MarkerId!.Value);
        var playerTokens = db.Participants
            .Where(x => x.CampaignId == campaignId && x.Role == ParticipantRole.Player && !x.IsHiddenFromPanel)
            .OrderBy(x => x.CreatedAt)
            .AsEnumerable()
            .Select(participant =>
            {
                playerPositions.TryGetValue(participant.Id, out var position);
                playerAreas.TryGetValue(participant.Id, out var area);
                playerAppearances.TryGetValue(participant.Id, out var appearance);
                return new BattlemapTokenDto(
                    participant.Id,
                    participant.DisplayName,
                    DtoMapper.Initials(participant.DisplayName),
                    DtoMapper.ColorKey(participant.Id),
                    position?.Column,
                    position?.Row,
                    position is null ? null : DtoMapper.Revision(position.Version),
                    AttackArea: area is null ? null : ToDto(area),
                    FootprintSize: appearance?.FootprintSize ?? 1,
                    StatusConditions: appearance?.StatusConditions.Select(x => x.ToString()).ToArray() ?? [],
                    RollPreset: isMaster || participant.Id == observer.Id ? Preset(appearance) : null);
            });
        var creatureCombatants = db.Combatants
            .Where(x => x.EncounterId == battlemap.EncounterId && x.ParticipantId == null && !x.IsBattlemapTokenRemoved)
            .OrderBy(x => x.CreationOrder)
            .ToArray();
        var linkedIds = creatureCombatants.Where(x => x.CreatureId != null).Select(x => x.CreatureId!.Value).Distinct().ToArray();
        var linkedCreatures = db.Creatures.Where(x => linkedIds.Contains(x.Id))
            .Select(x => new { x.Id, x.ImageRevision, x.ImageSourceUrl, x.Size })
            .AsEnumerable()
            .ToDictionary(x => x.Id);
        var creatureTokens = creatureCombatants
            .Select(combatant =>
            {
                creaturePositions.TryGetValue(combatant.Id, out var position);
                creatureAreas.TryGetValue(combatant.Id, out var area);
                creatureAppearances.TryGetValue(combatant.Id, out var appearance);
                var linked = combatant.CreatureId is { } linkedId ? linkedCreatures.GetValueOrDefault(linkedId) : null;
                return new BattlemapTokenDto(
                    combatant.Id,
                    combatant.Name,
                    DtoMapper.Initials(combatant.Name),
                    DtoMapper.ColorKey(combatant.Id),
                    position?.Column,
                    position?.Row,
                    position is null ? null : DtoMapper.Revision(position.Version),
                    IsCreature: true,
                    AttackArea: area is null ? null : ToDto(area),
                    // Creatures added before the map existed have no appearance row yet:
                    // their size still comes from the linked sheet (Large 2x2, Huge 3x3...).
                    FootprintSize: appearance?.FootprintSize ?? Footprint(linked?.Size),
                    StatusConditions: appearance?.StatusConditions.Select(x => x.ToString()).ToArray() ?? [],
                    ImageUrl: linked is null ? null : CreatureService.ImageUrl(campaignId, linked.Id, linked.ImageRevision, linked.ImageSourceUrl),
                    CreatureId: combatant.CreatureId,
                    RollPreset: isMaster ? Preset(appearance) : null);
            });
        var markers = db.BattlemapMarkers
            .Where(x => x.BattlemapId == battlemap.Id)
            .OrderBy(x => x.CreatedAt)
            .ToArray();
        var markerCreatureIds = markers.Where(x => x.CreatureId != null).Select(x => x.CreatureId!.Value).Distinct().ToArray();
        // A creature deleted after its token was placed simply loses the picture; the token stays.
        var markerCreatures = markerCreatureIds.Length == 0
            ? []
            : db.Creatures.Where(x => markerCreatureIds.Contains(x.Id))
                .Select(x => new { x.Id, x.ImageRevision, x.ImageSourceUrl })
                .AsEnumerable()
                .ToDictionary(x => x.Id);
        var markerTokens = markers
            .Select(marker =>
            {
                var source = marker.CreatureId is { } sourceCreatureId ? markerCreatures.GetValueOrDefault(sourceCreatureId) : null;
                markerPositions.TryGetValue(marker.Id, out var position);
                markerAreas.TryGetValue(marker.Id, out var area);
                markerAppearances.TryGetValue(marker.Id, out var appearance);
                return new BattlemapTokenDto(
                    marker.Id,
                    marker.Label,
                    DtoMapper.Initials(marker.Label),
                    DtoMapper.ColorKey(marker.Id),
                    position?.Column,
                    position?.Row,
                    position is null ? null : DtoMapper.Revision(position.Version),
                    AttackArea: area is null ? null : ToDto(area),
                    FootprintSize: appearance?.FootprintSize ?? 1,
                    StatusConditions: appearance?.StatusConditions.Select(x => x.ToString()).ToArray() ?? [],
                    IsMarker: true,
                    OwnerParticipantId: marker.OwnerParticipantId,
                    ImageUrl: source is null ? null : CreatureService.ImageUrl(campaignId, source.Id, source.ImageRevision, source.ImageSourceUrl),
                    RollPreset: isMaster || marker.OwnerParticipantId == observer.Id ? Preset(appearance) : null,
                    SourceKind: marker.CreatureId is not null ? "creature" : marker.CatalogItemId is not null ? "item" : null,
                    SourceId: marker.CreatureId ?? marker.CatalogItemId);
            });
        var tokens = playerTokens.Concat(creatureTokens).Concat(markerTokens).ToArray();
        if (observer.Role != ParticipantRole.Master && battlemap.FogMask is not null)
        {
            // Fog of war (spec 007, FR-021): the master's tokens (creatures and markers the
            // master owns) whose whole footprint is fogged never leave the server for players,
            // together with their attack areas. Player-owned tokens always stay visible.
            var masterIds = db.Participants
                .Where(x => x.CampaignId == campaignId && x.Role == ParticipantRole.Master)
                .Select(x => x.Id)
                .ToHashSet();
            tokens = tokens.Where(token =>
            {
                var ownedByMaster = token.IsCreature ||
                    (token.IsMarker && token.OwnerParticipantId is { } owner && masterIds.Contains(owner));
                if (!ownedByMaster || token.Column is null || token.Row is null) return true;
                return !battlemap.IsAreaFogged(token.Column.Value, token.Row.Value, token.FootprintSize);
            }).ToArray();
        }
        return new BattlemapSnapshotDto(
            battlemap.Id,
            battlemap.EncounterId,
            battlemap.Columns,
            battlemap.Rows,
            battlemap.IsGridVisible,
            DtoMapper.Revision(battlemap.Version),
            battlemap.ImageRevision,
            $"/api/campaigns/{campaignId}/encounters/{battlemap.EncounterId}/battlemap/image?revision={battlemap.ImageRevision}",
            battlemap.ImageMediaType,
            battlemap.ImageFileName,
            battlemap.UpdatedAt,
            tokens,
            battlemap.FogMask is null ? null : Convert.ToBase64String(battlemap.FogMask));
    }
    /// <summary>
    /// First appearance row of a creature token (e.g. created by a roll preset): it must start
    /// at the linked sheet's size, or a 2x2 Ogre added before the map would shrink to 1x1.
    /// </summary>
    private BattlemapTokenAppearance NewCreatureAppearance(Guid battlemapId, Combatant combatant)
    {
        var appearance = BattlemapTokenAppearance.ForCombatant(Guid.NewGuid(), battlemapId, combatant.Id);
        if (combatant.CreatureId is { } creatureId)
        {
            var size = db.Creatures.Where(x => x.Id == creatureId).Select(x => (CreatureSize?)x.Size).SingleOrDefault();
            appearance.SetFootprintSize(Footprint(size));
        }
        return appearance;
    }

    private static int Footprint(CreatureSize? size) => size switch
    {
        CreatureSize.Large => 2,
        CreatureSize.Huge => 3,
        CreatureSize.Gargantuan => 4,
        _ => 1
    };

    private static RollPresetDto? Preset(BattlemapTokenAppearance? appearance) =>
        appearance?.LastRollDie is { } die
            ? new RollPresetDto(appearance.LastRollCount ?? 1, die, appearance.LastRollAbility, appearance.LastRollBonus ?? 0)
            : null;

    private static byte[]? DecodeFogMask(string? base64)
    {
        if (string.IsNullOrEmpty(base64)) return null;
        // Bound the decode before allocating: base64 of the largest legal mask.
        if (base64.Length > (Battlemap.MaxFogMaskBytes + 2) / 3 * 4)
            throw new AppException(AppErrorKind.Validation, "A névoa enviada é grande demais para o grid.");
        try { return Convert.FromBase64String(base64); }
        catch (FormatException) { throw new AppException(AppErrorKind.Validation, "A névoa enviada é inválida."); }
    }

    private static AttackAreaDto ToDto(AttackArea area) => new(
        area.Id,
        area.Shape.ToString(),
        area.Radius,
        area.Width,
        area.DirectionDegrees,
        area.UpdatedAt);

    private static void EnsureRevision(string? supplied, byte[] current, string message)
    {
        if (string.IsNullOrWhiteSpace(supplied) ||
            !CryptographicEquals(supplied, DtoMapper.Revision(current)))
            throw new AppException(AppErrorKind.Conflict, message);
    }

    private static bool CryptographicEquals(string left, string right)
    {
        var leftBytes = System.Text.Encoding.UTF8.GetBytes(left);
        var rightBytes = System.Text.Encoding.UTF8.GetBytes(right);
        return leftBytes.Length == rightBytes.Length &&
            System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(leftBytes, rightBytes);
    }

    private static void ValidateImage(byte[] bytes, string mediaType)
    {
        if (bytes.Length is < 1 or > Battlemap.MaxImageBytes)
            throw new AppException(AppErrorKind.Validation, "A imagem deve ter no máximo 20 MB.");
        var valid = ImageFormat.IsValid(bytes, mediaType);
        if (!valid)
            throw new AppException(AppErrorKind.Validation, "A imagem deve ser PNG, JPEG ou WebP válido.");
    }
}
