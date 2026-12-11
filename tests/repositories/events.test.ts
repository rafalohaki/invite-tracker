import { beforeEach, describe, expect, test } from 'bun:test';
import { createRepositories } from '@/db/repositories/index.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G1 = '111111111111111111';
const G2 = '222222222222222222';

describe('EventRepository', () => {
    let repo: ReturnType<typeof createRepositories>['events'];

    beforeEach(() => {
        repo = createRepositories(createTestDb()).events;
    });

    test('creates, updates and deletes a series in guild scope', () => {
        const series = repo.createSeries(G1, {
            name: 'Monthly',
            type: 'contest',
            cadence: 'monthly',
            dayOfMonth: 1,
            durationDays: 7,
            topN: 3,
            rewardRoleId: '123456789012345678',
            rewardBonusInvites: 2,
            active: true,
        });
        expect(series.guildId).toBe(G1);
        expect(series.active).toBe(1);
        expect(repo.listSeries(G1)).toHaveLength(1);
        expect(repo.getSeries(G2, series.id)).toBeNull();

        const updated = repo.updateSeries(G1, series.id, { name: 'Renamed', active: false });
        expect(updated?.name).toBe('Renamed');
        expect(updated?.active).toBe(0);

        expect(repo.deleteSeries(G1, series.id)).toBe(1);
        expect(repo.getSeries(G1, series.id)).toBeNull();
    });

    test('creates an event and enforces scheduled edits', () => {
        const event = repo.createEvent(G1, {
            name: 'Contest',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 3,
        });
        expect(event.status).toBe('scheduled');
        expect(repo.getEvent(G2, event.id)).toBeNull();
        expect(repo.listEvents(G1)).toHaveLength(1);

        const updated = repo.updateEvent(G1, event.id, { name: 'Contest 2', topN: 5 });
        expect(updated?.name).toBe('Contest 2');
        expect(updated?.topN).toBe(5);

        const due = repo.startEvent(G1, event.id, '2026-12-02T00:00:00.000Z');
        expect(due?.status).toBe('active');
        expect(repo.updateEvent(G1, event.id, { name: 'Nope' })).toBeNull();
        expect(repo.startEvent(G1, event.id, '2026-12-03T00:00:00.000Z')).toBeNull();

        const ended = repo.endEvent(G1, event.id, '2026-12-15T00:00:00.000Z');
        expect(ended?.status).toBe('ended');
        expect(ended?.endsAt).toBe('2026-12-15T00:00:00.000Z');
    });

    test('lists due starts and ends with inclusive boundaries', () => {
        const a = repo.createEvent(G1, {
            name: 'A',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-02T00:00:00.000Z',
            topN: 1,
        });
        const b = repo.createEvent(G1, {
            name: 'B',
            type: 'contest',
            startsAt: '2026-12-05T00:00:00.000Z',
            endsAt: '2026-12-06T00:00:00.000Z',
            topN: 1,
        });
        expect(repo.listEventsDueToStart('2026-12-01T00:00:00.000Z').map((e) => e.id)).toEqual([a.id]);
        repo.startEvent(G1, a.id, '2026-12-01T00:00:00.000Z');
        repo.startEvent(G1, b.id, '2026-12-05T00:00:00.000Z');
        expect(repo.listEventsDueToEnd('2026-12-02T00:00:00.000Z').map((e) => e.id)).toEqual([a.id]);
    });

    test('ranks contest by validated joins inside the window only', () => {
        const db = createTestDb();
        repo = createRepositories(db).events;
        const event = repo.createEvent(G1, {
            name: 'Contest',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 2,
        });
        const insert = db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, ?, ?, 'CODE', ?, ?)`,
        );
        insert.run(G1, 'i1', 'u1', 'validated', '2026-12-02T00:00:00.000Z');
        insert.run(G1, 'i2', 'u1', 'validated', '2026-12-03T00:00:00.000Z');
        insert.run(G1, 'i3', 'u2', 'validated', '2026-12-04T00:00:00.000Z');
        insert.run(G1, 'i4', 'u3', 'pending', '2026-12-05T00:00:00.000Z');
        insert.run(G1, 'i5', 'u4', 'validated', '2027-01-01T00:00:00.000Z');
        insert.run(G2, 'i6', 'u5', 'validated', '2026-12-02T00:00:00.000Z');

        expect(repo.getLeaderboard(G1, event.id)).toEqual([
            { userId: 'u1', score: 2 },
            { userId: 'u2', score: 1 },
        ]);
    });

    test('updates series type and retries failed bonus awards', () => {
        const db = createTestDb();
        repo = createRepositories(db).events;
        const series = repo.createSeries(G1, {
            name: 'Series',
            type: 'contest',
            cadence: 'monthly',
            dayOfMonth: 1,
            durationDays: 7,
            topN: 1,
        });
        expect(repo.updateSeries(G1, series.id, { type: 'milestone' })?.type).toBe('milestone');

        const event = repo.createEvent(G1, {
            name: 'Bonus',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-02T00:00:00.000Z',
            topN: 1,
            rewardBonusInvites: 2,
        });
        const award = repo.ensureAward(G1, event.id, 'u1', 'bonus', null, 2);
        repo.markAwardFailed(G1, award.id, 'transient');
        repo.grantBonusAward(G1, award.id);
        expect(repo.getAward(G1, event.id, 'u1', 'bonus')?.status).toBe('granted');
        expect(
            db
                .query<{ amount: number }, [string, string]>(
                    'SELECT amount FROM BonusInvites WHERE guildId = ? AND userId = ?',
                )
                .get(G1, 'u1')?.amount,
        ).toBe(2);
    });

    test('listEventsWithPendingAwards includes events whose only award failed', () => {
        const event = repo.createEvent(G1, {
            name: 'Retry',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-02T00:00:00.000Z',
            topN: 1,
            rewardBonusInvites: 2,
        });
        const award = repo.ensureAward(G1, event.id, 'u1', 'bonus', null, 2);
        repo.markAwardFailed(G1, award.id, 'transient');
        repo.startEvent(G1, event.id, '2026-12-01T00:00:00.000Z');
        repo.endEvent(G1, event.id, '2026-12-02T00:00:00.000Z');

        expect(repo.listEventsWithPendingAwards().map((e) => e.id)).toEqual([event.id]);

        repo.grantBonusAward(G1, award.id);
        expect(repo.listEventsWithPendingAwards()).toEqual([]);
    });

    test('cancelling immediately after start does not violate the end-time check', () => {
        const event = repo.createEvent(G1, {
            name: 'Immediate',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-10T00:00:00.000Z',
            topN: 1,
        });
        const started = repo.startEvent(G1, event.id, '2026-12-01T00:00:00.000Z');
        expect(started?.status).toBe('active');
        const cancelled = repo.cancelEvent(G1, event.id, '2026-12-01T00:00:00.000Z');
        expect(cancelled?.status).toBe('cancelled');
        expect(Date.parse(cancelled!.endsAt)).toBeGreaterThan(Date.parse(cancelled!.startsAt));
    });

    test('custom entries override tracked joins', () => {
        const event = repo.createEvent(G1, {
            name: 'Custom',
            type: 'custom',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
        });
        repo.upsertEntry(event.id, 'u1', 5, 'note');
        repo.upsertEntry(event.id, 'u1', 7, 'note2');
        expect(repo.listEntries(event.id)).toEqual([
            { eventId: event.id, userId: 'u1', score: 7, note: 'note2', updatedAt: expect.any(String) },
        ]);
        expect(repo.getLeaderboard(G1, event.id)).toEqual([{ userId: 'u1', score: 7 }]);
    });

    test('awards are idempotent and bonus is granted once', () => {
        const db = createTestDb();
        repo = createRepositories(db).events;
        const event = repo.createEvent(G1, {
            name: 'Contest',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 1,
            rewardBonusInvites: 3,
        });
        const first = repo.ensureAward(G1, event.id, 'u1', 'bonus', null, 3);
        expect(first.status).toBe('pending');
        const second = repo.ensureAward(G1, event.id, 'u1', 'bonus', null, 3);
        expect(second.id).toBe(first.id);

        repo.grantBonusAward(G1, first.id);
        repo.grantBonusAward(G1, first.id);
        const bonus = db
            .query<{ amount: number }, [string, string]>(
                'SELECT amount FROM BonusInvites WHERE guildId = ? AND userId = ?',
            )
            .get(G1, 'u1');
        expect(bonus?.amount).toBe(3);
    });

    test('deleteAllInGuild removes only that guild', () => {
        const db = createTestDb();
        repo = createRepositories(db).events;
        const e1 = repo.createEvent(G1, {
            name: 'A',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-02T00:00:00.000Z',
            topN: 1,
        });
        const e2 = repo.createEvent(G2, {
            name: 'B',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-02T00:00:00.000Z',
            topN: 1,
        });
        repo.ensureAward(G1, e1.id, 'u1', 'role', '123456789012345678', null);
        repo.deleteAllInGuild(G1);
        expect(repo.getEvent(G1, e1.id)).toBeNull();
        expect(repo.getEvent(G2, e2.id)?.id).toBe(e2.id);
    });
});
