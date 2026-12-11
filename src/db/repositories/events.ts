import type { Database } from 'bun:sqlite';
import type {
    EventAwardRow,
    EventAwardStatus,
    EventAwardType,
    EventCadence,
    EventEntryRow,
    EventLeaderboardRow,
    EventRow,
    EventSeriesRow,
    EventStatus,
    EventType,
} from '@/types/db.ts';

export interface EventSeriesInput {
    name: string;
    type: EventType;
    cadence: EventCadence;
    dayOfMonth?: number | null;
    durationDays: number;
    threshold?: number | null;
    topN?: number | null;
    rewardRoleId?: string | null;
    rewardBonusInvites?: number;
    announceChannelId?: string | null;
    active?: boolean;
}

export type EventSeriesPatch = Partial<EventSeriesInput>;

export interface EventInput {
    seriesId?: string | null;
    name: string;
    type: EventType;
    startsAt: string;
    endsAt: string;
    threshold?: number | null;
    topN?: number | null;
    rewardRoleId?: string | null;
    rewardBonusInvites?: number;
    announceChannelId?: string | null;
}

export type EventPatch = Partial<
    Pick<
        EventInput,
        | 'name'
        | 'startsAt'
        | 'endsAt'
        | 'threshold'
        | 'topN'
        | 'rewardRoleId'
        | 'rewardBonusInvites'
        | 'announceChannelId'
    >
>;

export interface EventListFilter {
    status?: EventStatus;
    type?: EventType;
    seriesId?: string;
    limit?: number;
    offset?: number;
}

function iso(value: string): string {
    return new Date(value).toISOString();
}

function nowIso(): string {
    return new Date().toISOString();
}

export class EventRepository {
    private readonly db: Database;

    constructor(db: Database) {
        this.db = db;
    }

    // ---------------------------------------------------------------- series

    createSeries(guildId: string, input: EventSeriesInput): EventSeriesRow {
        const id = crypto.randomUUID();
        this.db
            .query(
                `INSERT INTO EventSeries
                 (id, guildId, name, type, cadence, dayOfMonth, durationDays, threshold, topN,
                  rewardRoleId, rewardBonusInvites, announceChannelId, active)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                guildId,
                input.name,
                input.type,
                input.cadence,
                input.dayOfMonth ?? null,
                input.durationDays,
                input.threshold ?? null,
                input.topN ?? null,
                input.rewardRoleId ?? null,
                input.rewardBonusInvites ?? 0,
                input.announceChannelId ?? null,
                input.active === false ? 0 : 1,
            );
        return this.getSeries(guildId, id)!;
    }

    getSeries(guildId: string, seriesId: string): EventSeriesRow | null {
        return (
            this.db
                .query<EventSeriesRow, [string, string]>('SELECT * FROM EventSeries WHERE guildId = ? AND id = ?')
                .get(guildId, seriesId) ?? null
        );
    }

    listSeries(guildId: string): EventSeriesRow[] {
        return this.db
            .query<EventSeriesRow, [string]>(
                'SELECT * FROM EventSeries WHERE guildId = ? ORDER BY createdAt DESC, id DESC',
            )
            .all(guildId);
    }

    listActiveMonthlySeries(): EventSeriesRow[] {
        return this.db
            .query<EventSeriesRow, []>(
                "SELECT * FROM EventSeries WHERE active = 1 AND cadence = 'monthly' ORDER BY guildId, createdAt",
            )
            .all();
    }

    updateSeries(guildId: string, seriesId: string, patch: EventSeriesPatch): EventSeriesRow | null {
        const current = this.getSeries(guildId, seriesId);
        if (!current) return null;
        const columns: string[] = [];
        const values: Array<string | number | null> = [];
        const set = (column: string, value: string | number | null): void => {
            columns.push(`${column} = ?`);
            values.push(value);
        };
        if (patch.name !== undefined) set('name', patch.name);
        if (patch.type !== undefined) set('type', patch.type);
        if (patch.cadence !== undefined) set('cadence', patch.cadence);
        if (patch.dayOfMonth !== undefined) set('dayOfMonth', patch.dayOfMonth);
        if (patch.durationDays !== undefined) set('durationDays', patch.durationDays);
        if (patch.threshold !== undefined) set('threshold', patch.threshold);
        if (patch.topN !== undefined) set('topN', patch.topN);
        if (patch.rewardRoleId !== undefined) set('rewardRoleId', patch.rewardRoleId);
        if (patch.rewardBonusInvites !== undefined) set('rewardBonusInvites', patch.rewardBonusInvites);
        if (patch.announceChannelId !== undefined) set('announceChannelId', patch.announceChannelId);
        if (patch.active !== undefined) set('active', patch.active ? 1 : 0);
        if (columns.length === 0) return current;
        columns.push(`updatedAt = ?`);
        values.push(nowIso());
        values.push(guildId, seriesId);
        this.db.query(`UPDATE EventSeries SET ${columns.join(', ')} WHERE guildId = ? AND id = ?`).run(...values);
        return this.getSeries(guildId, seriesId);
    }

    deleteSeries(guildId: string, seriesId: string): number {
        return Number(
            this.db.query('DELETE FROM EventSeries WHERE guildId = ? AND id = ?').run(guildId, seriesId).changes,
        );
    }

    // ---------------------------------------------------------------- events

    createEvent(guildId: string, input: EventInput): EventRow {
        if (input.seriesId) {
            const series = this.getSeries(guildId, input.seriesId);
            if (!series) throw new Error('series not found for guild');
        }
        const id = crypto.randomUUID();
        this.db
            .query(
                `INSERT INTO Events
                 (id, seriesId, guildId, name, type, status, startsAt, endsAt, threshold, topN,
                  rewardRoleId, rewardBonusInvites, announceChannelId)
                 VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                input.seriesId ?? null,
                guildId,
                input.name,
                input.type,
                iso(input.startsAt),
                iso(input.endsAt),
                input.threshold ?? null,
                input.topN ?? null,
                input.rewardRoleId ?? null,
                input.rewardBonusInvites ?? 0,
                input.announceChannelId ?? null,
            );
        return this.getEvent(guildId, id)!;
    }

    getEvent(guildId: string, eventId: string): EventRow | null {
        return (
            this.db
                .query<EventRow, [string, string]>('SELECT * FROM Events WHERE guildId = ? AND id = ?')
                .get(guildId, eventId) ?? null
        );
    }

    listEvents(guildId: string, filter: EventListFilter = {}): EventRow[] {
        const where = ['guildId = ?'];
        const values: Array<string | number> = [guildId];
        if (filter.status) {
            where.push('status = ?');
            values.push(filter.status);
        }
        if (filter.type) {
            where.push('type = ?');
            values.push(filter.type);
        }
        if (filter.seriesId) {
            where.push('seriesId = ?');
            values.push(filter.seriesId);
        }
        const limit = filter.limit ?? 100;
        const offset = filter.offset ?? 0;
        values.push(limit, offset);
        return this.db
            .query<EventRow, Array<string | number>>(
                `SELECT * FROM Events WHERE ${where.join(' AND ')} ORDER BY startsAt DESC, id DESC LIMIT ? OFFSET ?`,
            )
            .all(...values);
    }

    updateEvent(guildId: string, eventId: string, patch: EventPatch): EventRow | null {
        const current = this.getEvent(guildId, eventId);
        if (!current || current.status !== 'scheduled') return null;
        const columns: string[] = [];
        const values: Array<string | number | null> = [];
        const set = (column: string, value: string | number | null): void => {
            columns.push(`${column} = ?`);
            values.push(value);
        };
        if (patch.name !== undefined) set('name', patch.name);
        if (patch.startsAt !== undefined) set('startsAt', iso(patch.startsAt));
        if (patch.endsAt !== undefined) set('endsAt', iso(patch.endsAt));
        if (patch.threshold !== undefined) set('threshold', patch.threshold);
        if (patch.topN !== undefined) set('topN', patch.topN);
        if (patch.rewardRoleId !== undefined) set('rewardRoleId', patch.rewardRoleId);
        if (patch.rewardBonusInvites !== undefined) set('rewardBonusInvites', patch.rewardBonusInvites);
        if (patch.announceChannelId !== undefined) set('announceChannelId', patch.announceChannelId);
        if (columns.length === 0) return current;
        columns.push('updatedAt = ?');
        values.push(nowIso());
        values.push(guildId, eventId, 'scheduled');
        this.db
            .query(`UPDATE Events SET ${columns.join(', ')} WHERE guildId = ? AND id = ? AND status = ?`)
            .run(...values);
        return this.getEvent(guildId, eventId);
    }

    startEvent(guildId: string, eventId: string, atIso: string): EventRow | null {
        const at = iso(atIso);
        return (
            this.db
                .query<EventRow, [string, string, string, string, string]>(
                    `UPDATE Events
                     SET status = 'active',
                         startsAt = CASE WHEN startsAt > ? THEN ? ELSE startsAt END,
                         updatedAt = ?
                     WHERE guildId = ? AND id = ? AND status = 'scheduled'
                     RETURNING *`,
                )
                .get(at, at, nowIso(), guildId, eventId) ?? null
        );
    }

    endEvent(guildId: string, eventId: string, atIso: string): EventRow | null {
        const at = iso(atIso);
        return (
            this.db
                .query<EventRow, [string, string, string, string, string, string]>(
                    `UPDATE Events
                     SET status = 'ended',
                         endsAt = CASE WHEN endsAt > ? AND ? > startsAt THEN ? ELSE endsAt END,
                         updatedAt = ?
                     WHERE guildId = ? AND id = ? AND status = 'active'
                     RETURNING *`,
                )
                .get(at, at, at, nowIso(), guildId, eventId) ?? null
        );
    }

    deleteEvent(guildId: string, eventId: string): number {
        return Number(
            this.db
                .query("DELETE FROM Events WHERE guildId = ? AND id = ? AND status IN ('scheduled', 'cancelled')")
                .run(guildId, eventId).changes,
        );
    }

    cancelEvent(guildId: string, eventId: string, atIso: string): EventRow | null {
        const at = iso(atIso);
        return (
            this.db
                .query<EventRow, [string, string, string, string, string, string]>(
                    `UPDATE Events
                     SET status = 'cancelled',
                         endsAt = CASE WHEN status = 'active' AND endsAt > ? AND ? > startsAt THEN ? ELSE endsAt END,
                         updatedAt = ?
                     WHERE guildId = ? AND id = ? AND status IN ('scheduled', 'active')
                     RETURNING *`,
                )
                .get(at, at, at, nowIso(), guildId, eventId) ?? null
        );
    }

    listEventsDueToStart(nowIsoValue: string): EventRow[] {
        return this.db
            .query<EventRow, [string]>(
                "SELECT * FROM Events WHERE status = 'scheduled' AND startsAt <= ? ORDER BY startsAt, id",
            )
            .all(iso(nowIsoValue));
    }

    listEventsDueToEnd(nowIsoValue: string): EventRow[] {
        return this.db
            .query<EventRow, [string]>(
                "SELECT * FROM Events WHERE status = 'active' AND endsAt <= ? ORDER BY endsAt, id",
            )
            .all(iso(nowIsoValue));
    }

    listEndedEventsWithoutAwards(limit = 50): EventRow[] {
        return this.db
            .query<EventRow, [number]>(
                `SELECT * FROM Events
                 WHERE status = 'ended' AND awardsPreparedAt IS NULL
                 ORDER BY endsAt, id LIMIT ?`,
            )
            .all(limit);
    }

    markAwardsPrepared(guildId: string, eventId: string, atIso: string): boolean {
        return (
            Number(
                this.db
                    .query(
                        `UPDATE Events SET awardsPreparedAt = ?, updatedAt = ?
                         WHERE guildId = ? AND id = ? AND status = 'ended' AND awardsPreparedAt IS NULL`,
                    )
                    .run(iso(atIso), nowIso(), guildId, eventId).changes,
            ) === 1
        );
    }

    markAnnouncedStart(guildId: string, eventId: string, atIso: string): boolean {
        return (
            Number(
                this.db
                    .query(
                        `UPDATE Events SET announcedStartAt = ?, updatedAt = ?
                         WHERE guildId = ? AND id = ? AND announcedStartAt IS NULL`,
                    )
                    .run(iso(atIso), nowIso(), guildId, eventId).changes,
            ) === 1
        );
    }

    markAnnouncedEnd(guildId: string, eventId: string, atIso: string): boolean {
        return (
            Number(
                this.db
                    .query(
                        `UPDATE Events SET announcedEndAt = ?, updatedAt = ?
                         WHERE guildId = ? AND id = ? AND announcedEndAt IS NULL`,
                    )
                    .run(iso(atIso), nowIso(), guildId, eventId).changes,
            ) === 1
        );
    }

    getLatestEventForSeries(seriesId: string): EventRow | null {
        return (
            this.db
                .query<EventRow, [string]>(
                    'SELECT * FROM Events WHERE seriesId = ? ORDER BY startsAt DESC, id DESC LIMIT 1',
                )
                .get(seriesId) ?? null
        );
    }

    getNextEventForSeries(seriesId: string, afterIso: string): EventRow | null {
        return (
            this.db
                .query<EventRow, [string, string]>(
                    `SELECT * FROM Events
                     WHERE seriesId = ? AND status IN ('scheduled', 'active') AND startsAt > ?
                     ORDER BY startsAt ASC LIMIT 1`,
                )
                .get(seriesId, iso(afterIso)) ?? null
        );
    }

    listOpenSeriesEvents(seriesId: string): EventRow[] {
        return this.db
            .query<EventRow, [string]>(
                "SELECT * FROM Events WHERE seriesId = ? AND status IN ('scheduled', 'active') ORDER BY startsAt ASC",
            )
            .all(seriesId);
    }

    listActiveEventsWithoutStartAnnouncement(limit = 50): EventRow[] {
        return this.db
            .query<EventRow, [number]>(
                `SELECT * FROM Events
                 WHERE status = 'active' AND announcedStartAt IS NULL
                 ORDER BY startsAt, id LIMIT ?`,
            )
            .all(limit);
    }

    listEndedEventsWithoutEndAnnouncement(limit = 50): EventRow[] {
        return this.db
            .query<EventRow, [number]>(
                `SELECT * FROM Events
                 WHERE status = 'ended' AND announcedEndAt IS NULL
                 ORDER BY endsAt, id LIMIT ?`,
            )
            .all(limit);
    }

    listEventsWithPendingAwards(limit = 50): EventRow[] {
        return this.db
            .query<EventRow, [number]>(
                `SELECT DISTINCT e.* FROM Events e
                 JOIN EventAwards a ON a.eventId = e.id
                 WHERE e.status = 'ended' AND a.status IN ('pending', 'failed')
                 ORDER BY e.endsAt, e.id LIMIT ?`,
            )
            .all(limit);
    }

    // --------------------------------------------------------------- entries

    upsertEntry(eventId: string, userId: string, score: number, note: string | null): EventEntryRow {
        this.db
            .query(
                `INSERT INTO EventEntries (eventId, userId, score, note, updatedAt)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(eventId, userId) DO UPDATE SET
                   score = excluded.score,
                   note = excluded.note,
                   updatedAt = excluded.updatedAt`,
            )
            .run(eventId, userId, score, note, nowIso());
        return this.getEntry(eventId, userId)!;
    }

    getEntry(eventId: string, userId: string): EventEntryRow | null {
        return (
            this.db
                .query<EventEntryRow, [string, string]>('SELECT * FROM EventEntries WHERE eventId = ? AND userId = ?')
                .get(eventId, userId) ?? null
        );
    }

    listEntries(eventId: string): EventEntryRow[] {
        return this.db
            .query<EventEntryRow, [string]>(
                'SELECT * FROM EventEntries WHERE eventId = ? ORDER BY score DESC, userId ASC',
            )
            .all(eventId);
    }

    removeEntry(eventId: string, userId: string): number {
        return Number(
            this.db.query('DELETE FROM EventEntries WHERE eventId = ? AND userId = ?').run(eventId, userId).changes,
        );
    }

    // --------------------------------------------------------------- ranking

    getLeaderboard(guildId: string, eventId: string, limit = -1): EventLeaderboardRow[] {
        const event = this.getEvent(guildId, eventId);
        if (!event) return [];
        if (event.type === 'custom') {
            return this.db
                .query<EventLeaderboardRow, [string, number]>(
                    `SELECT userId, score FROM EventEntries
                     WHERE eventId = ?
                     ORDER BY score DESC, userId ASC
                     LIMIT ?`,
                )
                .all(eventId, limit);
        }
        return this.db
            .query<EventLeaderboardRow, [string, string, string, number]>(
                `SELECT inviterId AS userId, COUNT(*) AS score
                 FROM TrackedJoins
                 WHERE guildId = ?
                   AND status = 'validated'
                   AND joinTimestamp >= ?
                   AND joinTimestamp < ?
                 GROUP BY inviterId
                 ORDER BY score DESC, userId ASC
                 LIMIT ?`,
            )
            .all(guildId, event.startsAt, event.endsAt, limit);
    }

    // ---------------------------------------------------------------- awards

    ensureAward(
        guildId: string,
        eventId: string,
        userId: string,
        awardType: EventAwardType,
        roleId: string | null,
        amount: number | null,
    ): EventAwardRow {
        const event = this.getEvent(guildId, eventId);
        if (!event) throw new Error('event not found for guild');
        const id = crypto.randomUUID();
        this.db
            .query(
                `INSERT INTO EventAwards (id, eventId, guildId, userId, awardType, roleId, amount, status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(eventId, userId, awardType) DO NOTHING`,
            )
            .run(id, eventId, guildId, userId, awardType, roleId, amount, 'pending');
        return this.getAward(guildId, eventId, userId, awardType)!;
    }

    getAward(guildId: string, eventId: string, userId: string, awardType: EventAwardType): EventAwardRow | null {
        return (
            this.db
                .query<EventAwardRow, [string, string, string, string]>(
                    `SELECT * FROM EventAwards
                     WHERE guildId = ? AND eventId = ? AND userId = ? AND awardType = ?`,
                )
                .get(guildId, eventId, userId, awardType) ?? null
        );
    }

    resetFailedAwards(guildId: string, eventId: string): number {
        return Number(
            this.db
                .query(
                    `UPDATE EventAwards SET status = 'pending', reason = NULL, updatedAt = ?
                     WHERE guildId = ? AND eventId = ? AND status = 'failed'`,
                )
                .run(nowIso(), guildId, eventId).changes,
        );
    }

    listAwards(guildId: string, eventId: string, status?: EventAwardStatus): EventAwardRow[] {
        if (status) {
            return this.db
                .query<EventAwardRow, [string, string, string]>(
                    `SELECT * FROM EventAwards
                     WHERE guildId = ? AND eventId = ? AND status = ?
                     ORDER BY createdAt DESC, id DESC`,
                )
                .all(guildId, eventId, status);
        }
        return this.db
            .query<EventAwardRow, [string, string]>(
                `SELECT * FROM EventAwards
                 WHERE guildId = ? AND eventId = ?
                 ORDER BY createdAt DESC, id DESC`,
            )
            .all(guildId, eventId);
    }

    countAwardsByStatus(guildId: string, eventId: string): Record<EventAwardStatus, number> {
        const rows = this.db
            .query<{ status: EventAwardStatus; c: number }, [string, string]>(
                'SELECT status, COUNT(*) AS c FROM EventAwards WHERE guildId = ? AND eventId = ? GROUP BY status',
            )
            .all(guildId, eventId);
        const counts: Record<EventAwardStatus, number> = { pending: 0, granted: 0, failed: 0, revoked: 0 };
        for (const row of rows) counts[row.status] = row.c;
        return counts;
    }

    markRoleAwardGranted(guildId: string, awardId: string): boolean {
        return (
            Number(
                this.db
                    .query(
                        `UPDATE EventAwards SET status = 'granted', reason = NULL, updatedAt = ?
                         WHERE id = ? AND guildId = ? AND awardType = 'role' AND status IN ('pending', 'failed')`,
                    )
                    .run(nowIso(), awardId, guildId).changes,
            ) === 1
        );
    }

    markAwardFailed(guildId: string, awardId: string, reason: string): boolean {
        return (
            Number(
                this.db
                    .query(
                        `UPDATE EventAwards SET status = 'failed', reason = ?, updatedAt = ?
                         WHERE id = ? AND guildId = ? AND status IN ('pending', 'failed')`,
                    )
                    .run(reason, nowIso(), awardId, guildId).changes,
            ) === 1
        );
    }

    grantBonusAward(guildId: string, awardId: string): EventAwardRow | null {
        const tx = this.db.transaction(() => {
            const existing = this.db
                .query<EventAwardRow, [string, string]>(
                    "SELECT * FROM EventAwards WHERE id = ? AND guildId = ? AND awardType = 'bonus'",
                )
                .get(awardId, guildId);
            if (!existing) return null;
            if (existing.status === 'granted') return existing;
            const award = this.db
                .query<EventAwardRow, [string, string, string]>(
                    `UPDATE EventAwards SET status = 'granted', reason = NULL, updatedAt = ?
                     WHERE id = ? AND guildId = ? AND awardType = 'bonus' AND status IN ('pending', 'failed')
                     RETURNING *`,
                )
                .get(nowIso(), awardId, guildId);
            if (!award) return existing;
            this.db
                .query(
                    `INSERT INTO BonusInvites (guildId, userId, amount)
                     VALUES (?, ?, ?)
                     ON CONFLICT(guildId, userId) DO UPDATE SET
                       amount = amount + excluded.amount,
                       updatedAt = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
                )
                .run(award.guildId, award.userId, award.amount ?? 0);
            return award;
        });
        return tx();
    }

    markAwardRevoked(guildId: string, awardId: string, reason: string): boolean {
        return (
            Number(
                this.db
                    .query(
                        `UPDATE EventAwards SET status = 'revoked', reason = ?, updatedAt = ?
                         WHERE id = ? AND guildId = ? AND awardType = 'role' AND status = 'granted'`,
                    )
                    .run(reason, nowIso(), awardId, guildId).changes,
            ) === 1
        );
    }

    markAwardRevokeFailed(guildId: string, awardId: string, reason: string): boolean {
        return (
            Number(
                this.db
                    .query(
                        `UPDATE EventAwards SET reason = ?, updatedAt = ?
                         WHERE id = ? AND guildId = ? AND awardType = 'role' AND status = 'granted'`,
                    )
                    .run(reason, nowIso(), awardId, guildId).changes,
            ) === 1
        );
    }

    listGrantedRoleAwardsForSeries(seriesId: string, excludeEventId: string): EventAwardRow[] {
        return this.db
            .query<EventAwardRow, [string, string]>(
                `SELECT ea.* FROM EventAwards ea
                 JOIN Events e ON e.id = ea.eventId
                 WHERE e.seriesId = ?
                   AND e.id <> ?
                   AND ea.awardType = 'role'
                   AND ea.status = 'granted'
                 ORDER BY e.startsAt DESC, ea.createdAt DESC`,
            )
            .all(seriesId, excludeEventId);
    }

    revokeRoleAwardsForUserInSeries(
        seriesId: string,
        userId: string,
        roleId: string,
        reason: string,
        excludeEventId: string,
    ): number {
        return Number(
            this.db
                .query(
                    `UPDATE EventAwards SET status = 'revoked', reason = ?, updatedAt = ?
                     WHERE id IN (
                       SELECT ea.id FROM EventAwards ea
                       JOIN Events e ON e.id = ea.eventId
                       WHERE e.seriesId = ?
                         AND e.id <> ?
                         AND ea.userId = ?
                         AND ea.roleId = ?
                         AND ea.awardType = 'role'
                         AND ea.status = 'granted'
                     )`,
                )
                .run(reason, nowIso(), seriesId, excludeEventId, userId, roleId).changes,
        );
    }

    deleteAllInGuild(guildId: string): void {
        const tx = this.db.transaction(() => {
            this.db.query('DELETE FROM Events WHERE guildId = ?').run(guildId);
            this.db.query('DELETE FROM EventSeries WHERE guildId = ?').run(guildId);
        });
        tx();
    }
}
