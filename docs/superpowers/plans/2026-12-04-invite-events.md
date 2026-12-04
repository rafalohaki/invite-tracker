# Invite Events Engine — Implementation Plan

> **For the implementer:** Work task-by-task. Write the failing test first, run it, implement, run it again, then commit. Do not skip the gates.

**Goal:** Add contest, milestone, custom and monthly recurring invite events with automatic Discord role/bonus rewards, revocation, admin API and an editable Bootstrap panel section.

**Design:** `docs/events-design.md`

**Architecture:** One `EventRepository` owns all event tables. Pure ranking logic lives in `event-ranking.ts`. Reward execution lives in `event-rewards.ts`. Lifecycle lives in `event-scheduler.ts`, started after Discord ready. Admin routes/UI live in `src/admin/server.ts`. The admin panel only queues awards; the bot scheduler grants Discord roles.

**Tech stack:** Bun, TypeScript, `bun:sqlite`, discord.js, Zod, Bootstrap CSS, native `<dialog>`.

---

## Global Constraints

- UTC ISO strings only for persisted timestamps.
- Event window is `[startsAt, endsAt)`.
- Contest/milestone score counts only `TrackedJoins.status = 'validated'`.
- Bonus invites never count toward event score.
- Award idempotency: `UNIQUE(eventId, userId, awardType)`.
- Role revoke only for roles granted by `EventAwards` of the same series + roleId.
- No `innerHTML` with API data in the panel.
- All new API routes inherit panel auth, Origin guard, JSON content-type guard and 1 MB limit.
- Run `bun run verify` before every commit.

---

## Task 1: Event schema and types

**Files:**
- Create: `src/db/migrations/010_events.sql`
- Modify: `src/types/db.ts`
- Modify: `tests/migrations.test.ts`

**Step 1: Write failing migration tests**

Extend `tests/migrations.test.ts`:
- expected migration list ends with `010_events.sql`
- fresh DB has `EventSeries`, `Events`, `EventEntries`, `EventAwards`
- `EventAwards` rejects duplicate `(eventId,userId,awardType)`
- `Events` rejects invalid status
- `Events` has `awardsPreparedAt`, `announcedStartAt`, `announcedEndAt`

Run:
```bash
bun test tests/migrations.test.ts
```
Expected: FAIL — `010_events.sql` missing.

**Step 2: Add migration**

Create `010_events.sql` with:

- `EventSeries` (`id`, `guildId`, `name`, `type`, `cadence`, `dayOfMonth`, `durationDays`, `threshold`, `topN`, `rewardRoleId`, `rewardBonusInvites`, `announceChannelId`, `active`, timestamps)
- `Events` (`id`, `seriesId`, `guildId`, `name`, `type`, `status`, `startsAt`, `endsAt`, `threshold`, `topN`, `rewardRoleId`, `rewardBonusInvites`, `announceChannelId`, `awardsPreparedAt`, `announcedStartAt`, `announcedEndAt`, timestamps)
- `EventEntries` (`eventId`, `userId`, `score`, `note`, `updatedAt`, PK `(eventId,userId)`)
- `EventAwards` (`id`, `eventId`, `guildId`, `userId`, `awardType`, `roleId`, `amount`, `status`, `reason`, timestamps, UNIQUE `(eventId,userId,awardType)`)

Checks:
- type/status/cadence/award enums
- `endsAt > startsAt`
- `rewardBonusInvites` 0–10000
- `EventEntries.score` -1_000_000..1_000_000
- role award has `roleId` and null `amount`; bonus award has null `roleId` and amount 1–10000
- partial unique index on `EventSeries(guildId, rewardRoleId)` where active=1 and role not null
- indexes for due starts/ends, guild lists, awards, entries

**Step 3: Add row types**

In `src/types/db.ts` add:
```ts
export type EventType = 'contest' | 'milestone' | 'custom';
export type EventCadence = 'monthly' | 'none';
export type EventStatus = 'scheduled' | 'active' | 'ended' | 'cancelled';
export type EventAwardType = 'role' | 'bonus';
export type EventAwardStatus = 'pending' | 'granted' | 'failed' | 'revoked';

export interface EventSeriesRow { ... active: 0 | 1; ... }
export interface EventRow { ... status: EventStatus; awardsPreparedAt: string | null; announcedStartAt: string | null; announcedEndAt: string | null; ... }
export interface EventEntryRow { ... }
export interface EventAwardRow { ... }
export interface EventLeaderboardRow { userId: string; score: number; }
```

**Step 4: Verify**

```bash
bun test tests/migrations.test.ts
bun run typecheck
```
Expected: PASS.

**Review Focus:** Check timestamp text ordering, SQLite `CHECK` correctness, partial unique index syntax.

**Commit:**
```bash
git add src/db/migrations/010_events.sql src/types/db.ts tests/migrations.test.ts
git commit -m "feat(events): add event schema and row types"
```

---

## Task 2: EventRepository — series and events

**Files:**
- Create: `src/db/repositories/events.ts`
- Modify: `src/db/repositories/index.ts`
- Modify: `src/types/discord.ts`
- Create: `tests/repositories/events-series.test.ts`
- Create: `tests/repositories/events-core.test.ts`

**Step 1: Write failing repository tests**

Cover:
- create/get/list/update/delete series, guild isolation, active flag
- create event defaults to `scheduled`
- get/list filters by guild/status/type, order by `startsAt`
- update only allowed fields, type/status immutable through update
- legal transitions: `scheduled→active`, `active→ended`, `scheduled|active→cancelled`
- illegal transitions return null/0 and do not change status
- `startEvent` sets `startsAt = min(startsAt, at)`
- `endEvent` sets `endsAt = min(endsAt, at)`
- due lists respect `<= now`
- unique `(seriesId, startsAt)` prevents duplicate scheduled/active series event

**Step 2: Implement `EventRepository`**

Constructor `EventRepository(db: Database)`.

Interfaces (exact):
```ts
export interface EventSeriesInput { name; type; cadence; dayOfMonth?; durationDays; threshold?; topN?; rewardRoleId?; rewardBonusInvites?; announceChannelId?; active?; }
export type EventSeriesPatch = Partial<EventSeriesInput>;
export interface EventInput { seriesId?; name; type; startsAt; endsAt; threshold?; topN?; rewardRoleId?; rewardBonusInvites?; announceChannelId?; }
export type EventPatch = Partial<Pick<EventInput, 'name'|'startsAt'|'endsAt'|'threshold'|'topN'|'rewardRoleId'|'rewardBonusInvites'|'announceChannelId'>>;
```

Methods:
- `createSeries/getSeries/listSeries/updateSeries/deleteSeries/listActiveMonthlySeries`
- `createEvent/getEvent/listEvents/updateEvent`
- `startEvent/endEvent/cancelEvent`
- `listEventsDueToStart/listEventsDueToEnd`
- `getLatestEventForSeries/getNextEventForSeries`
- `deleteAllInGuild`

Use `crypto.randomUUID()`. Normalize dates with `new Date(v).toISOString()`. Use conditional `UPDATE ... WHERE status = ?` and return fresh row.

**Step 3: Wire repository**

Add `events: EventRepository` to `Repositories` and `createRepositories`.

**Step 4: Verify**

```bash
bun test tests/repositories/events-series.test.ts tests/repositories/events-core.test.ts
bun run verify
```

**Review Focus:** CAS transitions, time boundaries, guild isolation, series FK behavior.

**Commit:**
```bash
git add src/db/repositories/events.ts src/db/repositories/index.ts src/types/discord.ts tests/repositories/events-series.test.ts tests/repositories/events-core.test.ts
git commit -m "feat(events): add event repository"
```

---

## Task 3: Entries, awards and ranking

**Files:**
- Modify: `src/db/repositories/events.ts`
- Create: `src/services/event-ranking.ts`
- Create: `tests/repositories/events-entries.test.ts`
- Create: `tests/repositories/events-awards.test.ts`
- Create: `tests/services/event-ranking.test.ts`

**Step 1: Write failing tests**

Entries:
- upsert creates/updates custom score and note
- list sorted `score DESC, userId ASC`
- delete removes only one entry
- score bounds accepted/rejected by API, DB allows -1M..1M

Awards:
- `ensureAward` idempotent, never resets existing status
- role + bonus for same user allowed
- `listAwards` filters status
- `markAwardFailed` records reason
- `grantBonusAward` increments `BonusInvites` exactly once
- `listGrantedRoleAwardsForSeries` excludes current event
- `revokeRoleAwardsForUserInSeries` marks only matching role/user/series awards
- `deleteAllInGuild` removes only that guild

Ranking:
- contest: validated only, window `>= startsAt`, `< endsAt`, sort score desc/user asc
- milestone: `score >= threshold`
- custom: `EventEntries` only, ignores `TrackedJoins`
- bonus invites do not change score
- `topN` truncation, empty event, other guild excluded

**Step 2: Implement entries/awards methods**

Add to `EventRepository`:
```ts
upsertEntry/getEntry/listEntries/removeEntry
getLeaderboard(guildId, eventId, limit?)
ensureAward/getAward/listAwards
markRoleAwardGranted/markAwardFailed
grantBonusAward
markAwardRevoked/markAwardRevokeFailed
listGrantedRoleAwardsForSeries
revokeRoleAwardsForUserInSeries
```

`grantBonusAward` must update the award and `BonusInvites` in one transaction.

**Step 3: Implement `event-ranking.ts`**

```ts
export interface EventRankingResult {
    event: EventRow;
    entries: Array<{ rank: number; userId: string; score: number }>;
    qualifiers: Array<{ userId: string; score: number }>;
}

export function getEventRanking(repo: EventRepository, guildId: string, eventId: string): EventRankingResult;
```

Rules:
- contest: qualifiers = rank <= topN
- milestone: qualifiers = score >= threshold
- if both set: both conditions
- custom: entries
- no criteria + reward configured = invalid (API rejects earlier)

**Step 4: Verify**

```bash
bun test tests/repositories/events-entries.test.ts tests/repositories/events-awards.test.ts tests/services/event-ranking.test.ts
bun run verify
```

**Review Focus:** bonus idempotency, ranking window boundaries, tie ordering, custom entries isolation.

**Commit:**
```bash
git add src/db/repositories/events.ts src/services/event-ranking.ts tests/repositories/events-entries.test.ts tests/repositories/events-awards.test.ts tests/services/event-ranking.test.ts
git commit -m "feat(events): add entries, awards and ranking"
```

---

## Task 4: Reward planning and execution

**Files:**
- Create: `src/services/event-rewards.ts`
- Create: `tests/services/event-rewards.test.ts`
- Modify: `src/config/constants.ts`

**Step 1: Write failing tests**

Use Discord stubs:
- role added once for qualifier
- member already has role → granted without `roles.add`
- missing role → `failed` reason `role-not-found`
- no Manage Roles / role hierarchy → `failed`
- bonus adjusted once; retry does not duplicate
- role failure does not block bonus
- role and bonus awards independent
- pending award retried; granted/revoked skipped
- revoke old series role when user not qualified in latest ended event
- manually granted role (no award) never revoked
- `roles.remove` error leaves award `granted` with reason, retry later
- series + roleId isolation

**Step 2: Implement**

```ts
export interface EventRewardResult {
    grantedRole: number;
    grantedBonus: number;
    failed: number;
    pending: number;
    retried: number;
}

export function prepareEventAwards(repo: EventRepository, guildId: string, eventId: string): number;
export async function applyEventAwards(client: AppClient, ctx: AppContext, guildId: string, eventId: string): Promise<EventRewardResult>;
export async function revokeMissedSeriesRoles(client: AppClient, ctx: AppContext, seriesId: string, latestEventId: string): Promise<number>;
```

- `prepareEventAwards` creates pending role awards and grants bonus awards in a transaction.
- `applyEventAwards` processes `pending|failed` role awards; uses `canAssignRole` from `src/utils/permissions.ts`; throttle with `ROLE_ASSIGN_THROTTLE_MS`.
- `revokeMissedSeriesRoles` gets qualifiers for latest event, gets granted role awards from previous events, removes roles for users not in qualifiers, marks prior awards revoked.

**Step 3: Verify**

```bash
bun test tests/services/event-rewards.test.ts
bun run verify
```

**Review Focus:** role hierarchy checks, idempotency under retries, bonus transaction, no manual-role revocation.

**Commit:**
```bash
git add src/services/event-rewards.ts src/config/constants.ts tests/services/event-rewards.test.ts
git commit -m "feat(events): add reward planning and execution"
```

---

## Task 5: Scheduler, series and announcements

**Files:**
- Create: `src/services/event-scheduler.ts`
- Create: `src/services/event-announcer.ts`
- Modify: `src/utils/time.ts`
- Modify: `src/config/constants.ts`
- Modify: `src/i18n/custom-lang.yaml`
- Create: `tests/services/event-scheduler.test.ts`
- Create: `tests/services/event-announcer.test.ts`
- Modify: `tests/utils/time.test.ts`

**Step 1: Write failing tests**

Time helper:
- next monthly start UTC, day 1/28, Dec→Jan, current window, no backfill

Scheduler:
- due start `scheduled→active`
- due end `active→ended`, prepares awards
- one tick handles late start+end
- no duplicate transition/award/announcement
- manual start/end gets announced on next tick via `announcedStartAt/announcedEndAt`
- next series event created once, copies fields, no backfill
- inactive/non-monthly series creates nothing
- revoke after latest ended event
- one failure does not stop other guilds
- `stop()` clears timer and waits for in-flight tick
- `now` injected for tests

Announcer:
- sends to configured channel with no mentions
- no channel = no-op
- missing permissions does not change status
- PL/EN text from i18n

**Step 2: Implement time helper**

In `src/utils/time.ts`:
```ts
export function nextMonthlyStartUtc(dayOfMonth: number, durationDays: number, now: Date, latestStartsAt?: string | null): string;
```

**Step 3: Implement announcer**

`announceEventStarted(client, event)` and `announceEventEnded(client, event)`; fetch channel, `send`, `allowedMentions: { parse: [] }`. Add i18n keys `events.started`, `events.ended`.

**Step 4: Implement scheduler**

```ts
export interface EventSchedulerHandle { stop(): Promise<void>; }
export function startEventScheduler(client: AppClient, ctx: AppContext): EventSchedulerHandle;
export async function runEventSchedulerTick(client: AppClient, ctx: AppContext, now?: Date): Promise<void>;
```

Tick order:
1. start due events + mark `announcedStartAt` null
2. end due events + prepare awards
3. announce active/ended events with null announcement timestamps
4. apply pending role awards
5. create next series events
6. revoke missed series roles

Use `EVENT_SCHEDULER_INTERVAL_MS = 5 * 60 * 1000`; initial tick after 30s. Guard against overlapping ticks. Check `stopped` between users.

**Step 5: Verify**

```bash
bun test tests/utils/time.test.ts tests/services/event-scheduler.test.ts tests/services/event-announcer.test.ts
bun run verify
```

**Review Focus:** duplicate announcements, late ticks, monthly boundary, revoke ordering, shutdown safety.

**Commit:**
```bash
git add src/services/event-scheduler.ts src/services/event-announcer.ts src/utils/time.ts src/config/constants.ts src/i18n/custom-lang.yaml tests/services/event-scheduler.test.ts tests/services/event-announcer.test.ts tests/utils/time.test.ts
git commit -m "feat(events): add scheduler and announcements"
```

---

## Task 6: Admin API

**Files:**
- Modify: `src/admin/server.ts`
- Create: `tests/admin/events-api.test.ts`

**Step 1: Write failing API tests**

Auth/security:
- 401 without token on every event route
- 403 cross-origin write
- 415 text/plain
- 400 malformed JSON
- 413 oversized body
- 400 bad guild/event ID
- 404 event from another guild

CRUD:
- create contest/milestone/custom returns 201 + scheduled
- list filters guild/status/type
- patch only allowed fields; status/id/guildId rejected
- `startsAt < endsAt`, type enum, topN 1–100, threshold 1–1M, bonus 0–10000, snowflakes
- delete only future scheduled event without entries/awards, else 409
- series CRUD; delete series keeps historical events, null seriesId
- create series also creates first scheduled event

Actions:
- start only due scheduled
- end only active, prepares awards
- cancel scheduled/active
- apply rewards only ended; idempotent; returns queued/pending/failed counts
- repeated apply creates no duplicate awards
- pending role awards remain for scheduler

Read:
- leaderboard contest/milestone/custom correct
- awards filter status and counts
- custom entry PUT/DELETE endpoints
- awards do not leak across guilds

**Step 2: Add routes**

Add `PATCH` to mutation method list. Add routes before final 404:
```
GET/POST    /api/guilds/:gid/events
GET/PATCH/DELETE /api/guilds/:gid/events/:eid
POST        /api/guilds/:gid/events/:eid/start|end|cancel|apply-rewards
GET         /api/guilds/:gid/events/:eid/leaderboard
GET         /api/guilds/:gid/events/:eid/awards
PUT/DELETE  /api/guilds/:gid/events/:eid/entries/:uid
GET/POST    /api/guilds/:gid/event-series
PATCH/DELETE /api/guilds/:gid/event-series/:sid
```

Use Zod schemas described in `docs/events-design.md`. Use `prepareEventAwards` on `end`/`apply-rewards`; role execution happens in scheduler.

**Step 3: Verify**

```bash
bun test tests/admin/events-api.test.ts
bun run verify
```

**Review Focus:** status transition conflicts, idempotent apply, guild isolation, series delete behavior, custom entries.

**Commit:**
```bash
git add src/admin/server.ts tests/admin/events-api.test.ts
git commit -m "feat(events): add admin event API"
```

---

## Task 7: Admin UI — list, create, edit, duplicate

**Files:**
- Modify: `src/admin/server.ts`
- Create: `tests/admin/events-ui.test.ts`

**Step 1: Write failing HTML contract tests**

- logged-in `/` contains nav `Eventy`, `#events`, `#eventsList`, `#eventDialog`, `#eventForm`
- form fields: name, type, startsAt, endsAt, topN, threshold, rewardRoleId, rewardBonusInvites, announceChannelId
- dialog has `aria-labelledby`
- buttons for create/edit/duplicate/start/end/cancel/apply/delete
- destructive actions use confirm
- no raw API data in `innerHTML`
- JS references correct endpoints and redirects on 401

**Step 2: Add HTML**

Add nav link and section after `#guild-data`:
- header + guild label + refresh/new buttons
- filters: search, status, type, sort
- `#eventsList`
- native `<dialog id="eventDialog">` with form and `#eventFields`
- `#eventDetail` with meta, tabs Ranking/Awards, ranking container, awards container

**Step 3: Add JS**

Implement:
- `loadEvents`, `renderEvents`, filters/sort, status/type badges
- shared `eventFields` builder for create/edit/duplicate
- type-dependent visibility `topN`/`threshold`
- native datetime-local ↔ UTC ISO conversion
- client validation; server issues mapped to fields
- create POST, edit PATCH, duplicate opens prefilled dialog, delete only scheduled
- auto-refresh after actions
- `loadEvents` called from `loadConfig`; reset when guild changes
- `textContent`/`el` only

**Step 4: Verify**

```bash
bun test tests/admin/events-ui.test.ts
bun run verify
```

**Review Focus:** dialog focus/Esc, race on guild switch, no token/API leakage, mobile stacking.

**Commit:**
```bash
git add src/admin/server.ts tests/admin/events-ui.test.ts
git commit -m "feat(admin): add event list and editor"
```

---

## Task 8: Admin UI — details, ranking, awards

**Files:**
- Modify: `src/admin/server.ts`
- Modify: `tests/admin/events-ui.test.ts`

**Step 1: Add failing tests**

- detail shows meta, status, rule, reward
- ranking table: rank, user, score, note, updated
- awards table: user, type, value, status, reason
- awards filter by status
- apply button only for ended
- failed role award reason visible
- ranking empty state
- `eventDetail` hidden until selected

**Step 2: Implement**

- `openEventDetail`, `closeEventDetail`, `renderEventMeta`, `showEventTab`
- `loadEventDetail` fetch leaderboard + awards in parallel with sequence guards
- `renderRanking` and `renderAwards`
- custom entries editor (user ID, score, note, add/remove) only for custom events
- apply rewards button with confirm; refresh detail
- `formatTime`, status badges, Discord user links

**Step 3: Verify**

```bash
bun test tests/admin/events-ui.test.ts
bun run verify
```

**Review Focus:** stale detail after guild switch, custom entry validation, failed award visibility.

**Commit:**
```bash
git add src/admin/server.ts tests/admin/events-ui.test.ts
git commit -m "feat(admin): add event details and awards"
```

---

## Task 9: Scheduler integration and cleanup

**Files:**
- Modify: `src/events/ready.ts`
- Modify: `src/events/index.ts`
- Modify: `src/index.ts`
- Modify: `src/events/guild-delete.ts`
- Create: `tests/events/ready.test.ts`
- Create: `tests/events/guild-delete.test.ts`

**Step 1: Write failing integration tests**

- Ready starts validation and event scheduler
- `ReadyHandles.stopEventScheduler()` calls scheduler stop
- shutdown awaits event scheduler before `client.destroy()`
- guild delete cleanup removes series/events/entries/awards only with cleanup enabled
- no cross-guild deletion

**Step 2: Implement**

- `ReadyHandles` add `stopEventScheduler: () => Promise<void>`
- `registerReady` starts event scheduler after validation scheduler
- `registerEvents` default no-op handle
- `index.ts` shutdown order: cancel validation → await stop event scheduler → destroy client → admin stop → db close
- `guild-delete.ts` calls `ctx.repos.events.deleteAllInGuild(guildId)` when cleanup enabled

**Step 3: Verify**

```bash
bun test tests/events/ready.test.ts tests/events/guild-delete.test.ts
bun run verify
```

**Review Focus:** shutdown ordering, in-flight scheduler tick, deleted guild safety.

**Commit:**
```bash
git add src/events/ready.ts src/events/index.ts src/index.ts src/events/guild-delete.ts tests/events/ready.test.ts tests/events/guild-delete.test.ts
git commit -m "feat(events): wire scheduler into bot lifecycle"
```

---

## Task 10: Docs, full verification, live deploy

**Files:**
- Modify: `README.md`
- Modify: `docs/events-design.md` if implementation decisions changed
- Modify: `ROADMAP.md`
- Modify: `tests/migrations.test.ts` if migration count changed

**Step 1: Docs**

Add README section:
- event types
- how to create/edit/duplicate
- role hierarchy requirement
- monthly role maintenance
- apply rewards is idempotent
- scheduler timing 5 min
- custom entries
- cleanup behavior

**Step 2: Full verification**

```bash
bun run verify
```
Expected: all tests pass, typecheck and lint clean.

**Step 3: Local smoke**

Start panel with test DB and fixture event:
- create contest
- start
- add joins fixture
- end
- apply rewards twice
- verify one role award and one bonus
- verify ranking and awards UI
- verify series creates next event

**Step 4: Deploy**

```bash
git push origin MAIN
```
Restart Calagopus server:
```bash
curl -sk -b /tmp/opencode/cookies.txt \
  -H 'Content-Type: application/json' \
  -X POST -d '{"action":"restart"}' \
  http://127.0.0.1:8080/api/client/servers/ecedf2e0/power
```
Verify:
- panel `http://158.101.175.18:19132` → 302 login
- bot logs `Logged in as`
- event scheduler log `[EventTask] Scheduler armed`
- no crash loop

**Review Focus:** docs match implementation, live scheduler starts, role permissions available.

**Commit:**
```bash
git add README.md ROADMAP.md docs/events-design.md
git commit -m "docs(events): document event engine"
```

---

## Final Acceptance

- [ ] `bun run verify` passes.
- [ ] Admin can create/edit/duplicate/start/end/cancel/delete-draft events.
- [ ] Contest, milestone and custom rankings are correct.
- [ ] Award application is idempotent.
- [ ] Roles and bonuses are granted once.
- [ ] Monthly series creates next event.
- [ ] Role is revoked after a cycle without qualification.
- [ ] Failed role grants show reason in panel.
- [ ] Announcements are sent once per transition.
- [ ] Shutdown stops scheduler before closing DB.
- [ ] Live panel and bot both run after restart.
