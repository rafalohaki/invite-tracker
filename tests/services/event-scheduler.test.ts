import { beforeEach, describe, expect, test } from 'bun:test';
import { createRepositories } from '@/db/repositories/index.ts';
import { runEventSchedulerTick } from '@/services/event-scheduler.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G = '111111111111111111';

function fakeClient(): AppClient {
    return {
        channels: { fetch: async () => null },
        guilds: { cache: new Map(), fetch: async () => null },
    } as unknown as AppClient;
}

describe('event scheduler tick', () => {
    let ctx: AppContext;
    let client: AppClient;

    beforeEach(() => {
        const db = createTestDb();
        ctx = { db, repos: createRepositories(db) };
        client = fakeClient();
    });

    test('starts due events and ends due events', async () => {
        const dueStart = ctx.repos.events.createEvent(G, {
            name: 'Due start',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-02T00:00:00.000Z',
            topN: 1,
        });
        const dueEnd = ctx.repos.events.createEvent(G, {
            name: 'Due end',
            type: 'contest',
            startsAt: '2026-11-01T00:00:00.000Z',
            endsAt: '2026-11-02T00:00:00.000Z',
            topN: 1,
        });
        ctx.repos.events.startEvent(G, dueEnd.id, '2026-11-01T00:00:00.000Z');

        await runEventSchedulerTick(client, ctx, new Date('2026-12-01T12:00:00.000Z'));

        expect(ctx.repos.events.getEvent(G, dueStart.id)?.status).toBe('active');
        expect(ctx.repos.events.getEvent(G, dueEnd.id)?.status).toBe('ended');
        expect(ctx.repos.events.listAwards(G, dueEnd.id).length).toBe(0);
    });

    test('prepares awards for ended events and does not duplicate them', async () => {
        const event = ctx.repos.events.createEvent(G, {
            name: 'Ended',
            type: 'contest',
            startsAt: '2026-11-01T00:00:00.000Z',
            endsAt: '2026-11-02T00:00:00.000Z',
            topN: 1,
            rewardBonusInvites: 2,
        });
        const insert = ctx.db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, 'i1', 'u1', 'COD', 'validated', '2026-11-01T12:00:00.000Z')`,
        );
        insert.run(G);
        ctx.repos.events.startEvent(G, event.id, '2026-11-01T00:00:00.000Z');
        ctx.repos.events.endEvent(G, event.id, '2026-11-02T00:00:00.000Z');

        await runEventSchedulerTick(client, ctx, new Date('2026-11-20T00:00:00.000Z'));
        await runEventSchedulerTick(client, ctx, new Date('2026-11-20T00:05:00.000Z'));
        expect(ctx.repos.events.listAwards(G, event.id)).toHaveLength(1);
    });

    test('defers award preparation while pending joins remain in the event window', async () => {
        const event = ctx.repos.events.createEvent(G, {
            name: 'Ended',
            type: 'contest',
            startsAt: '2026-11-01T00:00:00.000Z',
            endsAt: '2026-11-02T00:00:00.000Z',
            topN: 1,
            rewardBonusInvites: 2,
        });
        const insert = ctx.db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, ?, ?, 'COD', ?, ?)`,
        );
        insert.run(G, 'i1', 'u1', 'validated', '2026-11-01T12:00:00.000Z');
        insert.run(G, 'i2', 'u2', 'pending', '2026-11-01T13:00:00.000Z');
        ctx.repos.events.startEvent(G, event.id, '2026-11-01T00:00:00.000Z');
        ctx.repos.events.endEvent(G, event.id, '2026-11-02T00:00:00.000Z');

        // A pending join inside the window means the ranking is not final yet.
        await runEventSchedulerTick(client, ctx, new Date('2026-11-20T00:00:00.000Z'));
        expect(ctx.repos.events.getEvent(G, event.id)?.awardsPreparedAt).toBeNull();
        expect(ctx.repos.events.listAwards(G, event.id)).toHaveLength(0);

        ctx.db.run("UPDATE TrackedJoins SET status = 'validated' WHERE inviteeId = 'i2'");
        await runEventSchedulerTick(client, ctx, new Date('2026-11-20T00:05:00.000Z'));
        expect(ctx.repos.events.getEvent(G, event.id)?.awardsPreparedAt).not.toBeNull();
        expect(ctx.repos.events.listAwards(G, event.id)).toHaveLength(1);
    });

    test('creates exactly one next monthly series event', async () => {
        const series = ctx.repos.events.createSeries(G, {
            name: 'Monthly',
            type: 'contest',
            cadence: 'monthly',
            dayOfMonth: 1,
            durationDays: 7,
            topN: 3,
        });
        await runEventSchedulerTick(client, ctx, new Date('2026-12-15T00:00:00.000Z'));
        const first = ctx.repos.events.listEvents(G);
        expect(first).toHaveLength(1);
        expect(first[0]?.seriesId).toBe(series.id);

        await runEventSchedulerTick(client, ctx, new Date('2026-12-15T00:05:00.000Z'));
        expect(ctx.repos.events.listEvents(G)).toHaveLength(1);
    });

    test('does not resurrect a monthly series whose latest event was cancelled', async () => {
        ctx.repos.events.createSeries(G, {
            name: 'Monthly',
            type: 'contest',
            cadence: 'monthly',
            dayOfMonth: 1,
            durationDays: 7,
            topN: 3,
        });
        await runEventSchedulerTick(client, ctx, new Date('2026-12-15T00:00:00.000Z'));
        const [created] = ctx.repos.events.listEvents(G);
        expect(created).toBeDefined();
        ctx.repos.events.cancelEvent(G, created!.id, '2026-12-15T00:10:00.000Z');

        await runEventSchedulerTick(client, ctx, new Date('2026-12-15T00:20:00.000Z'));
        const events = ctx.repos.events.listEvents(G);
        expect(events).toHaveLength(1);
        expect(events[0]?.status).toBe('cancelled');
    });
});
