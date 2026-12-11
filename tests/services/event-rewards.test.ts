import { beforeEach, describe, expect, test } from 'bun:test';
import { createRepositories } from '@/db/repositories/index.ts';
import { applyEventAwards, prepareEventAwards, revokeMissedSeriesRoles } from '@/services/event-rewards.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G = '111111111111111111';
const ROLE = '123456789012345678';
const ROLE2 = '223456789012345678';

interface Stub {
    client: AppClient;
    memberRoles: Map<string, unknown>;
}

function makeStub(options: { hasRole?: boolean; canManage?: boolean; roleAbove?: boolean } = {}): Stub {
    const memberRoles = new Map<string, unknown>();
    if (options.hasRole) memberRoles.set(ROLE, { id: ROLE });
    const role = { id: ROLE, managed: false, position: 1 };
    const role2 = { id: ROLE2, managed: false, position: 1 };
    const everyone = { id: G };
    const me = {
        permissions: { has: () => options.canManage !== false },
        roles: { highest: { position: options.roleAbove ? 0 : 10 } },
    };
    const member = {
        roles: {
            cache: { has: (id: string) => memberRoles.has(id) },
            add: async (input: string | { id: string } | Array<string | { id: string }>) => {
                for (const entry of Array.isArray(input) ? input : [input]) {
                    const id = typeof entry === 'string' ? entry : entry.id;
                    memberRoles.set(id, { id });
                }
            },
            remove: async () => {
                memberRoles.delete(ROLE);
            },
        },
    };
    const guild = {
        id: G,
        roles: {
            everyone,
            cache: new Map([
                [ROLE, role],
                [ROLE2, role2],
            ]),
            fetch: async () => role,
        },
        members: { me, fetch: async () => member },
    };
    const client = {
        guilds: { cache: new Map([[G, guild]]), fetch: async () => guild },
    } as unknown as AppClient;
    return { client, memberRoles };
}

describe('event rewards', () => {
    let ctx: AppContext;
    let stub: Stub;

    beforeEach(() => {
        const db = createTestDb();
        ctx = { db, repos: createRepositories(db) };
        stub = makeStub();
    });

    function endedContest(bonus = 3) {
        const event = ctx.repos.events.createEvent(G, {
            name: 'Contest',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 1,
            rewardRoleId: ROLE,
            rewardBonusInvites: bonus,
        });
        const insert = ctx.db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, ?, ?, 'COD', 'validated', ?)`,
        );
        insert.run(G, 'i1', 'u1', '2026-12-02T00:00:00.000Z');
        insert.run(G, 'i2', 'u1', '2026-12-03T00:00:00.000Z');
        insert.run(G, 'i3', 'u2', '2026-12-04T00:00:00.000Z');
        ctx.repos.events.startEvent(G, event.id, '2026-12-01T00:00:00.000Z');
        return ctx.repos.events.endEvent(G, event.id, '2026-12-31T00:00:00.000Z')!;
    }

    test('prepares and applies role and bonus exactly once', async () => {
        const event = endedContest(3);
        expect(prepareEventAwards(ctx.repos.events, G, event.id)).toBe(2);

        const first = await applyEventAwards(stub.client, ctx, G, event.id, { throttleMs: 0 });
        expect(first.grantedRole).toBe(1);
        expect(first.grantedBonus).toBe(1);
        expect(stub.memberRoles.has(ROLE)).toBe(true);
        expect(ctx.repos.bonusInvites.get(G, 'u1')).toBe(3);

        const second = await applyEventAwards(stub.client, ctx, G, event.id, { throttleMs: 0 });
        expect(second.grantedRole).toBe(0);
        expect(second.grantedBonus).toBe(0);
        expect(ctx.repos.bonusInvites.get(G, 'u1')).toBe(3);
    });

    test('does not call roles.add when member already has the role', async () => {
        stub = makeStub({ hasRole: true });
        const event = endedContest(0);
        prepareEventAwards(ctx.repos.events, G, event.id);
        const result = await applyEventAwards(stub.client, ctx, G, event.id, { throttleMs: 0 });
        expect(result.grantedRole).toBe(1);
        expect(stub.memberRoles.has(ROLE)).toBe(true);
    });

    test('marks role award failed when role is above bot', async () => {
        stub = makeStub({ roleAbove: true });
        const event = endedContest(0);
        prepareEventAwards(ctx.repos.events, G, event.id);
        const result = await applyEventAwards(stub.client, ctx, G, event.id, { throttleMs: 0 });
        expect(result.failed).toBe(1);
        const awards = ctx.repos.events.listAwards(G, event.id, 'failed');
        expect(awards[0]?.reason).toBe('role-above-bot');
    });

    test('retries a failed bonus award and re-runs role rewards with the new total', async () => {
        const event = endedContest(3);
        // u1 has 2 validated joins, so a threshold-5 role only becomes reachable through the bonus.
        ctx.repos.roleRewards.add(G, 5, ROLE2);
        prepareEventAwards(ctx.repos.events, G, event.id);
        const bonusAward = ctx.repos.events.getAward(G, event.id, 'u1', 'bonus')!;
        ctx.repos.events.markAwardFailed(G, bonusAward.id, 'transient');

        const result = await applyEventAwards(stub.client, ctx, G, event.id, { throttleMs: 0 });

        expect(result.grantedBonus).toBe(1);
        expect(ctx.repos.events.getAward(G, event.id, 'u1', 'bonus')?.status).toBe('granted');
        expect(ctx.repos.bonusInvites.get(G, 'u1')).toBe(3);
        // Bonus counts toward role-reward eligibility alongside validated joins.
        expect(stub.memberRoles.has(ROLE2)).toBe(true);

        const second = await applyEventAwards(stub.client, ctx, G, event.id, { throttleMs: 0 });
        expect(second.grantedBonus).toBe(0);
        expect(ctx.repos.bonusInvites.get(G, 'u1')).toBe(3);
    });

    test('bonus grant still succeeds when the guild is unavailable for role sync', async () => {
        const event = endedContest(3);
        prepareEventAwards(ctx.repos.events, G, event.id);
        const offline = {
            guilds: { cache: new Map(), fetch: async () => null },
        } as unknown as AppClient;

        const result = await applyEventAwards(offline, ctx, G, event.id, { throttleMs: 0 });

        expect(result.grantedBonus).toBe(1);
        expect(ctx.repos.bonusInvites.get(G, 'u1')).toBe(3);
    });

    test('revokes a previous series role when the latest cycle misses qualification', async () => {
        const series = ctx.repos.events.createSeries(G, {
            name: 'Monthly',
            type: 'milestone',
            cadence: 'monthly',
            dayOfMonth: 1,
            durationDays: 28,
            threshold: 2,
            rewardRoleId: ROLE,
        });
        const first = ctx.repos.events.createEvent(G, {
            seriesId: series.id,
            name: 'Month 1',
            type: 'milestone',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-28T00:00:00.000Z',
            threshold: 2,
            rewardRoleId: ROLE,
        });
        const insert = ctx.db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, ?, ?, 'COD', 'validated', ?)`,
        );
        insert.run(G, 'i1', 'u1', '2026-12-02T00:00:00.000Z');
        insert.run(G, 'i2', 'u1', '2026-12-03T00:00:00.000Z');
        insert.run(G, 'i3', 'u2', '2026-12-04T00:00:00.000Z');
        ctx.repos.events.startEvent(G, first.id, '2026-12-01T00:00:00.000Z');
        ctx.repos.events.endEvent(G, first.id, '2026-12-28T00:00:00.000Z');
        prepareEventAwards(ctx.repos.events, G, first.id);
        await applyEventAwards(stub.client, ctx, G, first.id, { throttleMs: 0 });
        expect(stub.memberRoles.has(ROLE)).toBe(true);

        const second = ctx.repos.events.createEvent(G, {
            seriesId: series.id,
            name: 'Month 2',
            type: 'milestone',
            startsAt: '2026-12-29T00:00:00.000Z',
            endsAt: '2027-01-28T00:00:00.000Z',
            threshold: 5,
            rewardRoleId: ROLE,
        });
        ctx.repos.events.startEvent(G, second.id, '2026-12-29T00:00:00.000Z');
        ctx.repos.events.endEvent(G, second.id, '2027-01-28T00:00:00.000Z');
        prepareEventAwards(ctx.repos.events, G, second.id);
        const revoked = await revokeMissedSeriesRoles(stub.client, ctx, G, series.id, second.id, { throttleMs: 0 });
        expect(revoked).toBe(1);
        expect(stub.memberRoles.has(ROLE)).toBe(false);
        expect(ctx.repos.events.listAwards(G, first.id, 'revoked').length).toBe(1);
    });
});
