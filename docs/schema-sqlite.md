# SQLite do Companion

Este guia descreve como identificar a versão do banco, fazer um backup restaurável e transportar os dados para o schema de uma versão posterior. O dicionário ao final cobre as **29 tabelas de aplicação** da `main` a partir do commit `8ca54cb` (PR #25). Confirme a versão no arquivo que você vai migrar.

## Identificar o banco em uso

Na Azure, o Compose monta `~/Companion/deploy/azure/data/companion.db` como `/data/companion.db` na API. No Compose da raiz, o mesmo caminho interno fica no volume Docker `companion-sqlite-data`. Nos dois casos, a API precisa usar o provedor `Sqlite`. Na VM:

```bash
cd ~/Companion/deploy/azure
sudo docker compose exec -T api printenv Database__Provider
sudo test -f data/companion.db
sudo sqlite3 -readonly data/companion.db \
  'SELECT MigrationId, ProductVersion FROM "__EFMigrationsHistory" ORDER BY MigrationId;'
```

O primeiro comando deve mostrar `Sqlite`. A consulta identifica o schema efetivo mesmo se o checkout ou a imagem da API estiverem em outro commit.

| Migração SQLite | Conteúdo |
| --- | --- |
| `20261122202707_InitialSqlite` | Cria as 29 tabelas de aplicação, as chaves estrangeiras e os índices. |
| `20261127131309_AddMarkerSources` | Adiciona `BattlemapMarkers.CatalogItemId` e `CreatureId`, ambos UUIDs opcionais em `TEXT`, sem FKs físicas. Marcadores existentes ficam com `NULL` nas duas colunas. |
| `20261128213719_AddBattlemapTokenRemoval` | Adiciona `Combatants.IsBattlemapTokenRemoved` (`INTEGER NOT NULL DEFAULT 0`). Marca a criatura cujo token o mestre removeu da reserva do mapa, sem apagar o combatente do encontro. Linhas existentes ficam com `0` e os tokens continuam visíveis. |

Se você atualizou a API ainda no PostgreSQL e depois converteu com o importador da mesma versão, a atualização equivalente no PostgreSQL se chama `20261127131302_AddMarkerSources`. O importador cria o schema pelas migrações **SQLite** da sua própria imagem, exige os mesmos conjuntos de tabelas e colunas na origem e no destino, copia os dados e compara hashes por linha. O histórico do PostgreSQL fica na origem. Para saber se o arquivo convertido já tem a atualização, procure **`20261127131309_AddMarkerSources`** no histórico SQLite. A remoção de tokens segue o mesmo padrão: `20261128213729_AddBattlemapTokenRemoval` no PostgreSQL e **`20261128213719_AddBattlemapTokenRemoval`** no SQLite. [Código do importador](../backend/tools/Companion.PostgreSqlToSqlite/Program.cs)

## Fazer e validar o backup na VM

Use a CLI `sqlite3` no Ubuntu (`sudo apt-get install sqlite3`, se necessário). O comando `.backup` produz uma cópia consistente mesmo com a API em execução e inclui os dados confirmados ainda no WAL. Para o backup final da migração, pare a API e qualquer outro gravador **antes** do comando e mantenha-os parados até a troca. Assim, nenhuma gravação posterior fica faltando na cópia. [Backup online do SQLite](https://sqlite.org/backup.html)

```bash
cd ~/Companion/deploy/azure
# Execute a linha abaixo apenas para o backup final da virada.
# sudo docker compose stop api
(
  set -eu
  umask 077
  backup_dir=$(mktemp -d "$HOME/companion-backup-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  cd "$backup_dir"
  sudo sqlite3 -batch -bail -readonly -cmd '.timeout 10000' \
    "$HOME/Companion/deploy/azure/data/companion.db" '.backup companion.db'
  sudo chown "$(id -u):$(id -g)" companion.db
  chmod 0600 companion.db

  integridade=$(sqlite3 -batch -bail -readonly companion.db 'PRAGMA integrity_check;')
  violacoes=$(sqlite3 -batch -bail -readonly companion.db 'PRAGMA foreign_key_check;')
  test "$integridade" = ok
  test -z "$violacoes"
  sqlite3 -batch -bail -readonly companion.db \
    'SELECT MigrationId, ProductVersion FROM "__EFMigrationsHistory" ORDER BY MigrationId;' \
    > migrations.txt
  sqlite3 -batch -bail -readonly companion.db '.schema' > schema.sql
  sha256sum companion.db migrations.txt schema.sql > SHA256SUMS
  printf 'Backup validado em %s\n' "$backup_dir"
)
```

Guarde a pasta fora da VM em armazenamento privado e verifique a transferência com `sha256sum -c SHA256SUMS` dentro da pasta recebida. Registre junto o commit da aplicação em uso e a data do backup. O `companion.db` contém campanhas, códigos de acesso, hashes de sessão, fichas, imagens e PDFs. Mantenha o arquivo fora do Git. `schema.sql` registra o DDL para inspeção e `migrations.txt` registra o histórico, enquanto o `companion.db` é o backup restaurável.

Se precisar também de uma representação em SQL, rode `sqlite3 -batch -bail -readonly companion.db '.dump' > companion-full.sql` dentro da pasta privada. Esse dump reúne dados e estrutura **da origem** e serve para reconstruir esse schema em outro arquivo vazio. Para levar os dados a outro schema, use uma das opções abaixo. [CLI do SQLite](https://sqlite.org/cli.html)

## Atualizar uma cópia com as migrações SQLite do EF

Use este caminho quando a versão de destino tem uma sequência de migrações SQLite que parte do histórico do seu backup. Trabalhe em uma cópia e use o **checkout da versão de destino** para gerar o SQL. A API chama `MigrateAsync()` na inicialização. Fazer a atualização antes, em um arquivo isolado, permite revisar o SQL e validar os dados antes de subir a API.

Exemplo para um backup cujo último ID seja `20261122202707_InitialSqlite`. Na raiz do checkout de destino, com o SDK .NET e o `dotnet-ef` compatível com o projeto:

```text
dotnet ef migrations script 20261122202707_InitialSqlite 20261127131309_AddMarkerSources --context SqliteCompanionDbContext --project backend/src/Companion.Infrastructure --startup-project backend/src/Companion.Api --output upgrade.sql
```

Revise `upgrade.sql` e transfira o arquivo SQL para a pasta privada do backup na VM. Aplique apenas se a cópia estiver na migração de origem do script. Para outra versão, substitua os dois IDs pelos IDs SQLite reais. [Scripts de migração do EF Core](https://learn.microsoft.com/en-us/ef/core/managing-schemas/migrations/applying#sql-scripts)

```bash
# Na pasta privada do backup, com upgrade.sql revisado.
(
  set -eu
  umask 077
  test ! -e companion-candidato.db
  sqlite3 -batch -bail -readonly companion.db '.backup companion-candidato.db'
  test "$(sqlite3 -batch -bail -readonly companion-candidato.db \
    'SELECT max(MigrationId) FROM "__EFMigrationsHistory";')" = 20261122202707_InitialSqlite
  sqlite3 -batch -bail -cmd 'PRAGMA foreign_keys=ON;' companion-candidato.db < upgrade.sql
  sqlite3 -batch -bail -readonly companion-candidato.db \
    'SELECT MigrationId FROM "__EFMigrationsHistory" ORDER BY MigrationId;
     PRAGMA table_info("BattlemapMarkers");
     PRAGMA integrity_check;
     PRAGMA foreign_key_check;'
)
```

No exemplo, o SQL gerado adiciona as duas colunas e registra a migração no mesmo commit da transação. A contagem e os valores das colunas anteriores devem ser iguais aos da origem. Se o backup já contém a migração de destino, use uma cópia dele diretamente. Para um avanço futuro, revise o DDL e os backfills antes de aprovar o candidato.

## Transferir os dados para um schema SQLite criado do zero

Use este caminho quando não há uma sequência de migrações que parta do histórico antigo, ou quando a versão de destino exige um mapeamento de dados próprio. Prepare um arquivo vazio **com as migrações da versão de destino**. Por exemplo, no checkout de destino, ajuste o caminho para um arquivo novo em uma pasta privada:

```text
dotnet ef database update --context SqliteCompanionDbContext --project backend/src/Companion.Infrastructure --startup-project backend/src/Companion.Api --connection "Data Source=companion-destino.db;Foreign Keys=True"
```

Esse comando aplica as migrações do EF sem subir a API. Preserve o histórico criado no destino. Consulte `PRAGMA table_xinfo("NomeDaTabela");` e `PRAGMA foreign_key_list("NomeDaTabela");` nos dois arquivos. Compare também os índices, restrições, collation e defaults em `.schema`. Defina o destino de **cada tabela e coluna**, inclusive colunas removidas, renomeadas, novas ou com tipos diferentes. Para uma coluna nova obrigatória sem default adequado, derive o valor explicitamente e valide o resultado. Se houver dados pré-carregados no destino, resolva IDs em conflito antes de importar.

No mesmo diretório, abra `sqlite3 -batch -bail companion-destino.db`. O trecho abaixo é um **exemplo parcial** para as duas versões documentadas. `mode=ro` protege o backup anexado. O roteiro completo deve ter os `INSERT` das 29 tabelas, ou um destino explicitamente definido para cada tabela que mudou. Preserve IDs, valores nulos e os bytes originais e liste as colunas em cada comando.

```sql
ATTACH DATABASE 'file:companion.db?mode=ro' AS origem;
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
PRAGMA defer_foreign_keys=ON;

INSERT INTO main."Campaigns" ("Id", "Name", "CreatedAt")
SELECT "Id", "Name", "CreatedAt" FROM origem."Campaigns";

-- Inclua as demais tabelas, inclusive Participants e Battlemaps.
INSERT INTO main."BattlemapMarkers"
  ("Id", "BattlemapId", "OwnerParticipantId", "Label", "CreatedAt", "CatalogItemId", "CreatureId")
SELECT "Id", "BattlemapId", "OwnerParticipantId", "Label", "CreatedAt", NULL, NULL
FROM origem."BattlemapMarkers";

PRAGMA main.foreign_key_check;
COMMIT;
DETACH DATABASE origem;
```

Os dois `NULL` acima se aplicam se a **origem for `InitialSqlite`**. Se já tem `AddMarkerSources`, copie ambas as colunas em vez de preenchê-las. Se a origem é anterior a `AddBattlemapTokenRemoval`, deixe `IsBattlemapTokenRemoved` fora do `INSERT` de `Combatants`: o default `0` mantém todos os tokens visíveis. Se a origem já tem a coluna, copie-a, senão tokens removidos voltam à reserva. A verificação adiada permite resolver autorreferências na mesma transação. As FKs são verificadas no `COMMIT`, e restrições `UNIQUE` e `CHECK` continuam valendo durante os `INSERT`. Não use `INSERT OR IGNORE` para contornar conflitos. Em modo interativo, se encontrar violações ou se o `COMMIT` falhar, execute `ROLLBACK`. [Chaves estrangeiras no SQLite](https://sqlite.org/foreignkeys.html)

Para gerar os `INSERT` das tabelas que mantêm nomes e tipos, rode a consulta abaixo em uma sessão com `origem` anexada. Ela imprime uma instrução por tabela da origem e exclui os metadados do EF. Revise o resultado antes de inseri-lo entre `BEGIN IMMEDIATE` e `COMMIT` no roteiro. Para o avanço de `InitialSqlite` para `AddMarkerSources`, as duas colunas opcionais podem ficar fora do `INSERT` gerado e receberão `NULL`. Para qualquer outra mudança de schema, ajuste as instruções envolvidas conforme o mapeamento.

```sql
WITH colunas AS (
  SELECT t.name AS tabela, (
    SELECT group_concat(printf('"%w"', nome), ', ')
    FROM (
      SELECT c.name AS nome
      FROM pragma_table_xinfo(t.name, 'origem') AS c
      WHERE c.hidden = 0
      ORDER BY c.cid
    )
  ) AS lista
  FROM origem.sqlite_schema AS t
  WHERE t.type = 'table'
    AND t.name NOT GLOB 'sqlite_*'
    AND t.name NOT GLOB '__EFMigrations*'
)
SELECT printf('INSERT INTO main."%w" (%s) SELECT %s FROM origem."%w";',
              tabela, lista, lista, tabela)
FROM colunas
ORDER BY tabela;
```

Para uma futura versão em **PostgreSQL**, monte o schema com as migrações PostgreSQL do destino e faça o transporte com um cliente que aceite parâmetros e tipos nativos. Converta UUIDs para `uuid`, flags para `boolean`, ticks UTC para `timestamp with time zone`, decimais em texto para `numeric` e bytes para `bytea`, conforme o DDL de destino. O PostgreSQL pode arredondar timestamps para microssegundos. Aplique também a semântica de versões geradas pelo destino. O importador do repositório implementa apenas o caminho PostgreSQL → SQLite.

## Validar e publicar o arquivo

1. No candidato, `PRAGMA integrity_check;` deve retornar `ok` e `PRAGMA foreign_key_check;` deve retornar zero linhas. Confira a última linha de `__EFMigrationsHistory` contra a versão da API que vai usar o arquivo.
2. Compare origem e destino por tabela. Para colunas que permanecem iguais, confira a contagem e compare as linhas pela PK, incluindo JSON e BLOBs. Em SQLite, com a origem anexada, use `SELECT colunas FROM origem."Tabela" EXCEPT SELECT colunas FROM main."Tabela"` e repita no sentido inverso. As duas consultas devem retornar zero linhas para a projeção que deveria ser preservada. Para dados transformados, compare o resultado com o mapeamento aprovado. SQLite compara BLOBs byte a byte. Confira também as referências lógicas sem FK descritas no dicionário.
3. Suba a versão de destino em um ambiente isolado com uma cópia do candidato. Teste uma campanha existente, ficha e inventário, acesso de participante, mapa com marcadores, imagens ou PDFs e ao menos uma rolagem. A API também executa backfill de nomes e seeders ao iniciar. Revise os logs e repita as verificações depois da inicialização.
4. Se houve gravações em produção durante o ensaio, pare os gravadores, faça um backup final e repita a migração nele. No deploy Azure, instale o candidato em `deploy/azure/data/companion.db` com UID/GID `1654:1654` e modo `0600`, mantendo a pasta gravável pela API. Preserve uma cópia validada do banco anterior fora da pasta. Antes de substituir, confirme que nenhum escritor está ativo e que não há WAL, SHM ou rollback journal pendente do arquivo antigo. Se houver, encerre os acessos e deixe o SQLite finalizar o journal antes da troca. [Configuração do SQLite na Azure](deploy-azure-sqlite.md)
5. Confirme `COMPANION_DATABASE_PROVIDER=Sqlite` e a conexão `Data Source=/data/companion.db;Mode=ReadWrite;Foreign Keys=True;Default Timeout=20`. Suba a API de destino e confira `/health` e uma campanha real. Para voltar, pare a API e use a imagem anterior com a cópia anterior. Se já houve gravações no arquivo novo, preserve-o e reconcilie os dados antes de voltar.

## Dicionário de dados

### Tipos e convenções

| Tipo no dicionário | Representação em SQLite |
| --- | --- |
| `uuid` | `TEXT`, formato com hífens. O importador escreve em maiúsculas. Preserve grafia e valor ao copiar entre SQLite, pois comparações binárias podem distinguir maiúsculas e minúsculas. |
| `text` | `TEXT`. Preserve strings, enums textuais, chaves normalizadas e JSON no formato original. |
| `integer` | `INTEGER`. Pontuação, ordem, coordenadas de grade e demais inteiros. |
| `bool` | `INTEGER`, `0` ou `1`. |
| `utcTicks` | `INTEGER`, número de intervalos de 100 ns desde `0001-01-01T00:00:00Z` no calendário gregoriano. O Unix epoch equivale a `621355968000000000` ticks. Não trate como segundos ou milissegundos Unix. |
| `decimal` | `TEXT`, decimal com separador `.` em cultura invariável. Preserve precisão sem passar por ponto flutuante. Usado em `Creatures.ChallengeValue` e `CampaignMapPoints.X/Y`. |
| `blob` | `BLOB`. Inclui anexos, imagens, máscaras, hashes e revisões. Preserve os bytes. |

`?` marca coluna anulável. `PK` marca a chave primária. Os defaults físicos estão indicados após `=`. Nos vínculos abaixo, `CASCADE`, `NO ACTION` e `RESTRICT` descrevem a exclusão no DDL. Para índices auxiliares e predicados exatos dos índices únicos parciais, use o `schema.sql` exportado ou a consulta:

```sql
SELECT type, tbl_name, name, sql
FROM sqlite_schema
WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
ORDER BY tbl_name, type, name;
```

Os campos `Version` são tokens binários de concorrência. A API SQLite gera 16 bytes aleatórios a cada inclusão/alteração pelo EF. Copie o valor existente no backup. `Revision`, `ImageRevision` e `AvatarRevision` são UUIDs, usados separadamente.

O JSON mora em `Data` das fichas, inventário, magias, características e rolagens salvas, em `Template` dos catálogos, em `CatalogSpells.Classes`, em `DiceRolls.ValuesJson` e nas listas de ações de `Creatures` (`Traits`, `Actions`, `BonusActions`, `Reactions`, `LegendaryActions`). Se o destino mudar o formato do JSON, veja os modelos da versão de destino antes de transformar o conteúdo. [Mapeamento das fichas e catálogos](../backend/src/Companion.Infrastructure/Persistence/CharacterConfigurations.cs) · [Demais mapeamentos](../backend/src/Companion.Infrastructure/Persistence/ModelConfigurations.cs)

### Vínculos que precisam de conferência adicional

- `CharacterSheets` pertence à conta identificada por `OwnerKey`, com unicidade e collation `BINARY`. Seu `ParticipantId` é a PK da ficha, sem FK para `Participants`. Uma ficha pode sobreviver à exclusão de um participante ou de uma campanha. Copie as fichas antes de considerar qualquer limpeza de órfãos.
- `InventoryItems.CatalogItemId`, `CharacterSpells.CatalogSpellId` e as duas referências de origem do marcador não têm FK física. Verifique os vínculos contra o catálogo ou compêndio conforme a regra do recurso na versão de destino. Preserve também os UUIDs de autoria e de campanha sem FK, como `CampaignKnowledgeContributions.CreatedByParticipantId` e `ParticipantSessions.CampaignId`.
- `Creatures`, `CatalogItems` e `CatalogSpells` aceitam linhas globais com `CampaignId=NULL` e linhas de campanha com ou sem referência ao registro-base. Preserve ambos os conjuntos e as referências ao próprio catálogo.
- `AttackAreas`, `BattlemapTokenAppearances` e `BattlemapTokenPositions` exigem exatamente um entre `ParticipantId`, `CombatantId` e `MarkerId`. Os índices únicos parciais garantem uma linha por mapa e dono em cada uma dessas tabelas.
- `SeedVersions` é dado de aplicação. Preserve-o junto com os catálogos e o compêndio correspondentes. O EF mantém `__EFMigrationsHistory(MigrationId, ProductVersion)` e usa `__EFMigrationsLock(Id, Timestamp)` para controlar a migração. Esses objetos acompanham o backup físico. Em uma importação para schema novo, deixe o EF criar e manter os metadados daquele destino.

### Campanhas, participantes e sessão

#### `Campaigns`

Campanhas e datas de criação.

```text
Id uuid PK
Name text
CreatedAt utcTicks
```

#### `CampaignAccessCodes`

Códigos de ingresso por campanha e papel.

```text
Code text PK
CampaignId uuid
Role text
```

- FKs em `CampaignId` → `Campaigns.Id` (CASCADE).
- Unicidade de `(CampaignId, Role)`.

#### `Participants`

Identidade, papel e estado do participante na campanha.

```text
Id uuid PK
CampaignId uuid
DisplayName text
NameKey text?
Role text
TokenHash blob
CreatedAt utcTicks
InitiativeModifier integer?
CurrentHitPoints integer?
MaxHitPoints integer?
AvatarRevision uuid?
IsHiddenFromPanel bool = 0
```

- FKs em `CampaignId` → `Campaigns.Id` (CASCADE).
- Unicidade de `(CampaignId, Role, NameKey)` onde `[NameKey] IS NOT NULL`, `(TokenHash)`.

#### `ParticipantSessions`

Hashes das sessões dos participantes.

```text
Id uuid PK
ParticipantId uuid
CampaignId uuid
TokenHash blob
CreatedAt utcTicks
LastSeenAt utcTicks
```

- FKs em `ParticipantId` → `Participants.Id` (CASCADE).
- Unicidade de `(TokenHash)`.

#### `ParticipantAvatars`

Imagem de avatar e revisão.

```text
ParticipantId uuid PK
Content blob
MediaType text
Revision uuid
UpdatedAt utcTicks
```

- FKs em `ParticipantId` → `Participants.Id` (CASCADE).


### Conhecimento e mapas da campanha

#### `CampaignKnowledgeEntries`

Entradas da campanha, visibilidade e anexos.

```text
Id uuid PK
CampaignId uuid
Kind text
Title text
Summary text?
SharedDescription text?
IsPlayerVisible bool
CreatedByParticipantId uuid
CreatedAt utcTicks
UpdatedAt utcTicks
Version blob
ImageContent blob?
ImageMediaType text?
ImageFileName text?
PdfContent blob?
PdfFileName text?
```

- FKs em `CampaignId` → `Campaigns.Id` (CASCADE).

#### `CampaignKnowledgeContributions`

Contribuições registradas nas entradas.

```text
Id uuid PK
EntryId uuid
Body text
CreatedByParticipantId uuid
CreatedAt utcTicks
UpdatedAt utcTicks
```

- FKs em `EntryId` → `CampaignKnowledgeEntries.Id` (CASCADE).

#### `CampaignKnowledgeMasterNotes`

Anotação do mestre, com no máximo uma linha por entrada.

```text
EntryId uuid PK
Body text
UpdatedByParticipantId uuid
UpdatedAt utcTicks
Version blob
```

- FKs em `EntryId` → `CampaignKnowledgeEntries.Id` (CASCADE).

#### `CampaignMapPoints`

Pontos sobre uma entrada do tipo mapa.

```text
Id uuid PK
MapEntryId uuid
Title text
Description text?
X decimal
Y decimal
CreatedByParticipantId uuid
CreatedAt utcTicks
UpdatedAt utcTicks
```

- FKs em `MapEntryId` → `CampaignKnowledgeEntries.Id` (CASCADE).


### Encontros, rolagens e tabuleiro

#### `Encounters`

Encontros, rodada e turno corrente.

```text
Id uuid PK
CampaignId uuid
Status text
Round integer
CurrentTurnIndex integer?
CreatedAt utcTicks
EndedAt utcTicks?
Version blob
```

- FKs em `CampaignId` → `Campaigns.Id` (CASCADE).

#### `Combatants`

Participantes ou criaturas no encontro, com iniciativa e PV.

```text
Id uuid PK
EncounterId uuid
ParticipantId uuid?
Name text
InitiativeModifier integer
Initiative integer?
CurrentHitPoints integer?
MaxHitPoints integer?
CreationOrder integer
IsHitPointsHidden bool
CreatureId uuid?
Version blob
IsBattlemapTokenRemoved bool = 0
```

- `IsBattlemapTokenRemoved` vale só para criaturas (`ParticipantId` nulo): o token some da reserva e do mapa, e o combatente continua no encontro. O token de um jogador segue `Participants.IsHiddenFromPanel`.

- FKs em `CreatureId` → `Creatures.Id` (NO ACTION), `EncounterId` → `Encounters.Id` (CASCADE), `ParticipantId` → `Participants.Id` (NO ACTION).
- Unicidade de `(EncounterId, CreationOrder)`, `(EncounterId, ParticipantId)` onde `[ParticipantId] IS NOT NULL`.

#### `DiceRolls`

Histórico de rolagens. `ClientRequestId` participa da deduplicação.

```text
Id uuid PK
CampaignId uuid
ParticipantId uuid
ClientRequestId uuid
Expression text
ValuesJson text
Modifier integer
Total integer
CreatedAt utcTicks
RevealedAt utcTicks?
Label text?
```

- FKs em `CampaignId` → `Campaigns.Id` (RESTRICT), `ParticipantId` → `Participants.Id` (RESTRICT).
- Unicidade de `(ParticipantId, ClientRequestId)`.

#### `CombatAttacks`

Ataques associados a encontro, autor e rolagem.

```text
Id uuid PK
EncounterId uuid
AuthorParticipantId uuid
DiceRollId uuid
ClientRequestId uuid
Damage integer
CreatedAt utcTicks
```

- FKs em `AuthorParticipantId` → `Participants.Id` (NO ACTION), `DiceRollId` → `DiceRolls.Id` (NO ACTION), `EncounterId` → `Encounters.Id` (CASCADE).
- Unicidade de `(AuthorParticipantId, ClientRequestId)`, `(DiceRollId)`.

#### `CombatAttackTargets`

Resultado de um ataque por combatente alvo.

```text
AttackId uuid PK (1)
CombatantId uuid PK (2)
DamageApplied integer
HitPointsBefore integer
HitPointsAfter integer
```

- FKs em `AttackId` → `CombatAttacks.Id` (CASCADE), `CombatantId` → `Combatants.Id` (NO ACTION).

#### `Battlemaps`

Tabuleiro do encontro, imagem, grade e máscara de névoa.

```text
Id uuid PK
EncounterId uuid
ImageContent blob
ImageMediaType text
ImageFileName text
ImageRevision uuid
Columns integer
Rows integer
IsGridVisible bool = 1
CreatedAt utcTicks
UpdatedAt utcTicks
Version blob
FogMask blob?
```

- FKs em `EncounterId` → `Encounters.Id` (CASCADE).
- Unicidade de `(EncounterId)`.

#### `BattlemapMarkers`

Marcadores do mapa e suas referências opcionais de origem.

```text
Id uuid PK
BattlemapId uuid
OwnerParticipantId uuid
Label text
CreatedAt utcTicks
CatalogItemId uuid?
CreatureId uuid?
```

- FKs em `BattlemapId` → `Battlemaps.Id` (CASCADE), `OwnerParticipantId` → `Participants.Id` (NO ACTION).

#### `BattlemapTokenPositions`

Posições de tokens na grade.

```text
Id uuid PK
BattlemapId uuid
ParticipantId uuid?
CombatantId uuid?
MarkerId uuid?
Column integer
Row integer
UpdatedAt utcTicks
Version blob
```

- FKs em `BattlemapId` → `Battlemaps.Id` (CASCADE), `CombatantId` → `Combatants.Id` (NO ACTION), `MarkerId` → `BattlemapMarkers.Id` (NO ACTION), `ParticipantId` → `Participants.Id` (NO ACTION).
- Unicidade de `(BattlemapId, CombatantId)` onde `[CombatantId] IS NOT NULL`, `(BattlemapId, MarkerId)` onde `[MarkerId] IS NOT NULL`, `(BattlemapId, ParticipantId)` onde `[ParticipantId] IS NOT NULL`.
- Restrição `CHECK` exige exatamente um dono.

#### `BattlemapTokenAppearances`

Tamanho, condições e última rolagem associada a um token.

```text
Id uuid PK
BattlemapId uuid
ParticipantId uuid?
CombatantId uuid?
MarkerId uuid?
FootprintSize integer
StatusConditions text
Version blob
LastRollCount integer?
LastRollDie integer?
LastRollAbility text?
LastRollBonus integer?
```

- FKs em `BattlemapId` → `Battlemaps.Id` (CASCADE), `CombatantId` → `Combatants.Id` (NO ACTION), `MarkerId` → `BattlemapMarkers.Id` (NO ACTION), `ParticipantId` → `Participants.Id` (NO ACTION).
- Unicidade de `(BattlemapId, CombatantId)` onde `[CombatantId] IS NOT NULL`, `(BattlemapId, MarkerId)` onde `[MarkerId] IS NOT NULL`, `(BattlemapId, ParticipantId)` onde `[ParticipantId] IS NOT NULL`.
- Restrição `CHECK` exige exatamente um dono.

#### `AttackAreas`

Geometria da área de ataque de um token.

```text
Id uuid PK
BattlemapId uuid
ParticipantId uuid?
CombatantId uuid?
MarkerId uuid?
Shape text
Radius integer
Width integer?
DirectionDegrees integer?
CreatedAt utcTicks
UpdatedAt utcTicks
Version blob
```

- FKs em `BattlemapId` → `Battlemaps.Id` (CASCADE), `CombatantId` → `Combatants.Id` (NO ACTION), `MarkerId` → `BattlemapMarkers.Id` (NO ACTION), `ParticipantId` → `Participants.Id` (NO ACTION).
- Unicidade de `(BattlemapId, CombatantId)` onde `[CombatantId] IS NOT NULL`, `(BattlemapId, MarkerId)` onde `[MarkerId] IS NOT NULL`, `(BattlemapId, ParticipantId)` onde `[ParticipantId] IS NOT NULL`.
- Restrição `CHECK` exige exatamente um dono.


### Fichas

#### `CharacterSheets`

Ficha associada à conta de jogador.

```text
ParticipantId uuid PK
OwnerKey text
Data text
Version blob
CreatedAt utcTicks
UpdatedAt utcTicks
```

- Unicidade de `(OwnerKey)`.

#### `CharacterFeatures`

Características da ficha e ordem de exibição.

```text
Id uuid PK
ParticipantId uuid
SortOrder integer
Data text
CreatedAt utcTicks
```

- FKs em `ParticipantId` → `CharacterSheets.ParticipantId` (CASCADE).

#### `CharacterSpells`

Magias da ficha, inclusive anotações personalizadas.

```text
Id uuid PK
ParticipantId uuid
SortOrder integer
CatalogSpellId uuid?
Data text
CreatedAt utcTicks
```

- FKs em `ParticipantId` → `CharacterSheets.ParticipantId` (CASCADE).

#### `InventoryItems`

Itens da ficha, inclusive dados personalizados.

```text
Id uuid PK
ParticipantId uuid
SortOrder integer
CatalogItemId uuid?
Data text
Version blob
CreatedAt utcTicks
```

- FKs em `ParticipantId` → `CharacterSheets.ParticipantId` (CASCADE).

#### `SavedRolls`

Configurações de rolagem salvas na ficha.

```text
Id uuid PK
ParticipantId uuid
SortOrder integer
Data text
CreatedAt utcTicks
```

- FKs em `ParticipantId` → `CharacterSheets.ParticipantId` (CASCADE).


### Catálogo, compêndio e seed

#### `CatalogItems`

Catálogo global de itens e registros por campanha.

```text
Id uuid PK
CampaignId uuid?
BaseId uuid?
Slug text
Name text
NameEn text?
Category text
Subcategory text?
Rarity text?
RequiresAttunement bool
Cost text?
Template text
SearchKey text
SearchText text
IsRemovedFromCatalog bool
RequiresBaseItem bool
```

- FKs em `BaseId` → `CatalogItems.Id` (NO ACTION), `CampaignId` → `Campaigns.Id` (CASCADE).
- Unicidade de `(CampaignId, BaseId)` onde `[CampaignId] IS NOT NULL AND [BaseId] IS NOT NULL`, `(Slug)` onde `[CampaignId] IS NULL`.

#### `CatalogSpells`

Catálogo global de magias e registros por campanha.

```text
Id uuid PK
CampaignId uuid?
BaseId uuid?
Slug text
Name text
NameEn text?
Level integer
School text?
Ritual bool
Concentration bool
Classes text
HigherLevels text?
Template text
SearchKey text
SearchText text
IsRemovedFromCatalog bool
```

- FKs em `BaseId` → `CatalogSpells.Id` (NO ACTION), `CampaignId` → `Campaigns.Id` (CASCADE).
- Unicidade de `(CampaignId, BaseId)` onde `[CampaignId] IS NOT NULL AND [BaseId] IS NOT NULL`, `(Slug)` onde `[CampaignId] IS NULL`.

#### `Creatures`

Compêndio global de criaturas e registros por campanha.

```text
Id uuid PK
CampaignId uuid?
BaseCreatureId uuid?
Slug text?
Name text
NameEn text?
SearchKey text
SourceBook text
SourceUrl text?
Size text
Type text
Alignment text?
ArmorClass integer
ArmorClassNote text?
HitPoints integer
HitDice text?
Speed text?
Initiative integer?
Strength integer
Dexterity integer
Constitution integer
Intelligence integer
Wisdom integer
Charisma integer
SavingThrows text?
Skills text?
DamageVulnerabilities text?
DamageResistances text?
DamageImmunities text?
ConditionImmunities text?
Senses text?
Languages text?
ChallengeRating text
ChallengeValue decimal
ExperiencePoints integer?
ProficiencyBonus integer?
Traits text
Actions text
BonusActions text
Reactions text
LegendaryActions text
LegendaryActionsIntro text?
Notes text?
ImageSourceUrl text?
ImageRevision uuid?
IsRemovedFromCompendium bool
CreatedAt utcTicks
UpdatedAt utcTicks
Version blob
```

- FKs em `BaseCreatureId` → `Creatures.Id` (NO ACTION), `CampaignId` → `Campaigns.Id` (CASCADE).
- Unicidade de `(CampaignId, BaseCreatureId)` onde `[CampaignId] IS NOT NULL AND [BaseCreatureId] IS NOT NULL`, `(Slug)` onde `[CampaignId] IS NULL AND [Slug] IS NOT NULL`.

#### `CreatureImages`

Imagem binária associada à criatura.

```text
CreatureId uuid PK
Content blob
MediaType text
Revision uuid
FromSource bool
```

- FKs em `CreatureId` → `Creatures.Id` (CASCADE).

#### `SeedVersions`

Hash e data de aplicação do conteúdo de cada seeder.

```text
Key text PK
Hash text
AppliedAt utcTicks
```

## Referência no código

- [Migrações SQLite e snapshot do EF](../backend/src/Companion.Infrastructure/Persistence/SqliteMigrations)
- [DbContext SQLite e conversão dos tipos](../backend/src/Companion.Infrastructure/Persistence/SqliteCompanionDbContext.cs)
- [Inicialização da API, migração e seeders](../backend/src/Companion.Api/Program.cs)
- [Deploy local com SQLite](deploy-local-sqlite.md)
- [Deploy na Azure com SQLite](deploy-azure-sqlite.md)
