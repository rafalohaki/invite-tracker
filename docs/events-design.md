# Eventy zaproszeń — design

## Cel

Dodać do Invite Trackera system eventów, który pozwala robić:

- konkursy zaproszeń (top N),
- progi / milestone (każdy, kto osiągnie próg),
- custom eventy z ręcznie dodawanymi punktami,
- cykliczne eventy miesięczne z automatycznym nadawaniem i odbieraniem roli.

Panel admina ma pozwalać tworzyć, uruchamiać, kończyć i podglądać eventy oraz ich rankingi.

## Zakres

### W zakresie

- Tabele `EventSeries`, `Events`, `EventEntries`, `EventAwards`.
- Typy: `contest`, `milestone`, `custom`.
- Nagrody: rola Discord i/lub bonusowe zaproszenia.
- Automatyczne ogłoszenia start/koniec, jeśli ustawiony kanał.
- Automatyczne nadawanie ról po zakończeniu eventu.
- Automatyczne odbieranie roli, jeśli użytkownik nie spełnił progu w kolejnym cyklu.
- Cykl miesięczny: series tworzy kolejne eventy.
- Panel: lista, tworzenie, start/stop/end, ranking, historia nagród.
- Idempotencja nagród: jedna nagroda danego typu na event/użytkownika.
- Obsługa błędów uprawnień: brak Manage Roles / rola wyżej w hierarchii → award `failed`, widoczny w panelu.

### Poza zakresem

- Giveaways losowe.
- Eventy poza Discordem.
- Integracje z zewnętrznymi botami.
- Zaawansowane reguły typu „2 z 3 miesięcy”.
- Automatyczne tworzenie kanałów pod eventy.

## Decyzje

- Ranking contest/milestone liczy **tylko zatwierdzone zaproszenia** z `TrackedJoins` w oknie eventu. Bonusy nie wpływają na ranking eventu.
- Custom event używa `EventEntries` (ręczne punkty).
- Rola jest odbierana tylko wtedy, gdy została nadana przez event engine (`EventAwards`), nie ruszamy ról nadanych ręcznie.
- Domyślnie rola jest odbierana po jednym pełnym cyklu bez kwalifikacji. Można to później skonfigurować.
- Cykl miesięczny liczymy w UTC; panel pokazuje czas lokalny.
- Eventy są per guild.
- Nagrody są idempotentne: retry nie dubluje roli ani bonusu.

## Model danych

### `EventSeries`

- `id` TEXT PK
- `guildId` TEXT
- `name` TEXT
- `type` TEXT (`contest` | `milestone` | `custom`)
- `cadence` TEXT (`monthly` | `none`)
- `dayOfMonth` INTEGER (1–28)
- `durationDays` INTEGER
- `threshold` INTEGER NULL
- `topN` INTEGER NULL
- `rewardRoleId` TEXT NULL
- `rewardBonusInvites` INTEGER DEFAULT 0
- `announceChannelId` TEXT NULL
- `active` INTEGER DEFAULT 1
- `createdAt`, `updatedAt`

### `Events`

- `id` TEXT PK
- `seriesId` TEXT NULL
- `guildId` TEXT
- `name` TEXT
- `type` TEXT
- `status` TEXT (`scheduled` | `active` | `ended` | `cancelled`)
- `startsAt`, `endsAt` TEXT (UTC ISO)
- `threshold` INTEGER NULL
- `topN` INTEGER NULL
- `rewardRoleId` TEXT NULL
- `rewardBonusInvites` INTEGER DEFAULT 0
- `announceChannelId` TEXT NULL
- `createdAt`, `updatedAt`

### `EventEntries`

- `eventId` TEXT
- `userId` TEXT
- `score` INTEGER
- `note` TEXT NULL
- `updatedAt`
- PK (`eventId`, `userId`)

### `EventAwards`

- `id` TEXT PK
- `eventId` TEXT
- `guildId` TEXT
- `userId` TEXT
- `awardType` TEXT (`role` | `bonus`)
- `roleId` TEXT NULL
- `amount` INTEGER NULL
- `status` TEXT (`pending` | `granted` | `failed` | `revoked`)
- `reason` TEXT NULL
- `createdAt`, `updatedAt`
- UNIQUE (`eventId`, `userId`, `awardType`)

## API panelu

```
GET    /api/guilds/:guildId/events
POST   /api/guilds/:guildId/events
GET    /api/guilds/:guildId/events/:eventId
PATCH  /api/guilds/:guildId/events/:eventId
POST   /api/guilds/:guildId/events/:eventId/start
POST   /api/guilds/:guildId/events/:eventId/end
POST   /api/guilds/:guildId/events/:eventId/cancel
GET    /api/guilds/:guildId/events/:eventId/leaderboard
GET    /api/guilds/:guildId/events/:eventId/awards
POST   /api/guilds/:guildId/events/:eventId/apply-rewards
GET    /api/guilds/:guildId/event-series
POST   /api/guilds/:guildId/event-series
PATCH  /api/guilds/:guildId/event-series/:seriesId
DELETE /api/guilds/:guildId/event-series/:seriesId
```

Walidacje:

- `type` z enum, `status` tylko przez akcje.
- `roleId`, `channelId`, `userId` — snowflake 17–20.
- `threshold` >= 1, `topN` 1–100, `rewardBonusInvites` 0–10000.
- `startsAt < endsAt`, `durationDays` 1–365.
- Custom score: integer, ±1 000 000.

## Scheduler

Nowy `src/services/event-scheduler.ts`, tick co 5 minut:

1. `scheduled` + `startsAt <= now` → `active`, announce.
2. `active` + `endsAt <= now` → `ended`, compute awards, grant.
3. Series: jeśli brak następnego eventu w horyzoncie, utwórz kolejny.
4. Revocation: dla serii z `rewardRoleId`, sprawdź posiadaczy ról z poprzedniego cyklu; jeśli brak kwalifikacji w zakończonym cyklu → odbierz rolę, oznacz `revoked`.

Scheduler uruchamiany w `src/index.ts` obok validation schedulera. Wymaga zalogowanego `Client`.

## Ranking

Contest/milestone:

```sql
SELECT inviterId AS userId, COUNT(*) AS score
FROM TrackedJoins
WHERE guildId = ?
  AND status = 'validated'
  AND joinTimestamp >= ?
  AND joinTimestamp < ?
GROUP BY inviterId
ORDER BY score DESC, userId ASC
```

Custom: `EventEntries` joined with users.

## Panel UI

Nowa sekcja **Eventy**:

- lista eventów: nazwa, typ, status, daty, nagroda;
- formularz: nazwa, typ, start/end, próg/topN, rola, bonus, kanał ogłoszeń;
- szczegóły: ranking, kwalifikujący się, historia nagród, błędy;
- akcje: start, end, cancel, apply rewards;
- series: miesięczny, dzień startu, długość.

### Edytowanie w panelu

Panel ma pozwalać wygodnie edytować eventy bez frameworka:

- lista eventów z akcjami: **Edytuj**, **Duplikuj**, **Start**, **Zakończ**, **Anuluj**, **Usuń draft**.
- edycja w natywnym `<dialog>` (Bootstrap styling, bez Bootstrap JS):
  - formularz wypełniony aktualnymi wartościami,
  - pola zależą od typu: `topN` dla contest, `threshold` dla milestone,
  - walidacja inline przy polach,
  - zapis przez `PATCH`, anulowanie bez zmian.
- duplikowanie eventu tworzy draft z tymi samymi ustawieniami i nowymi datami.
- podgląd rankingu na żywo w szczegółach eventu.
- historia nagród z filtrem po statusie (`granted`, `failed`, `revoked`).
- series: edycja szablonu miesięcznego, podgląd następnego eventu.
- wszystkie akcje destrukcyjne z potwierdzeniem.
- statusy i błędy `role add failed` widoczne przy evencie, nie tylko w logach.


## Bezpieczeństwo

- Wszystkie endpointy za auth panelu.
- Walidacja snowflake i zakresów.
- Nagrody tylko dla guild z eventu.
- Sprawdzenie hierarchii roli bota przed nadaniem.
- Brak logowania tokenów; logi tylko ID i wyników.

## Testy

- CRUD events/series.
- Ranking contest/milestone/custom.
- Idempotencja awards.
- Role grant/revoke z mockiem Discord.
- Scheduler: start/end/next series.
- Walidacje API i 401.
- Migracje.

## Definition of done

- Panel pozwala stworzyć i uruchomić event.
- Bot ogłasza start/koniec.
- Ranking liczy się poprawnie.
- Rola i bonus są nadawane raz.
- Rola jest odbierana po cyklu bez progu.
- Wszystkie testy i `bun run verify` przechodzą.
