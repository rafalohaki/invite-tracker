import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { Collection, Events, type Guild, type GuildMember } from 'discord.js';
import { createRepositories } from '@/db/repositories/index.ts';
import { registerGuildMemberAdd } from '@/events/guild-member-add.ts';
import { cacheGuildInvites, clearGuildCache } from '@/services/invite-cache.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const BOT_ID = 'bot';
const GUILD_ID = 'g1';
const ROLE_ID = 'role1';
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

interface FetchHold {
    started: { promise: Promise<void>; resolve: (value: void | PromiseLike<void>) => void };
    gate: Promise<void>;
    armed: boolean;
}

interface FakeInviteState {
    uses: number;
    inviterId: string | null;
}

interface FakeLiveInvite {
    code: string;
    uses: number;
    inviter: { id: string } | null;
    inviterId: string | null;
}

type JoinHandler = (member: GuildMember) => Promise<void> | undefined;

interface Harness {
    ctx: AppContext;
    roleGrants: string[];
    maxActiveFetches: number;
    addInvite(code: string, uses: number, inviterId: string | null): void;
    setUses(code: string, uses: number): void;
    seedCache(): Promise<void>;
    /** Holds the next invites.fetch until `release()` — lets a test freeze a handler mid-cycle. */
    holdNextFetch(): { started: Promise<void>; release: () => void };
    emit(userId: string, createdAt?: number): Promise<void>;
}

function createHarness(): Harness {
    const db = createTestDb();
    const ctx: AppContext = { db, repos: createRepositories(db) };
    const invites = new Map<string, FakeInviteState>();
    const handlers = new Map<string, JoinHandler>();
    const roleGrants: string[] = [];
    let activeFetches = 0;
    let maxActiveFetches = 0;
    let hold: FetchHold | null = null;

    const role = { id: ROLE_ID, name: 'Fan', managed: false, position: 1 };

    const guild = {
        id: GUILD_ID,
        invites: {
            fetch: async () => {
                activeFetches++;
                maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
                if (hold?.armed) {
                    hold.armed = false;
                    hold.started.resolve();
                    await hold.gate;
                }
                const collection = new Collection<string, FakeLiveInvite>();
                for (const [code, inv] of invites) {
                    collection.set(code, {
                        code,
                        uses: inv.uses,
                        inviter: inv.inviterId ? { id: inv.inviterId } : null,
                        inviterId: inv.inviterId,
                    });
                }
                activeFetches--;
                return collection;
            },
        },
        members: {
            me: { permissions: { has: () => true }, roles: { highest: { position: 100 } } },
        },
        roles: {
            everyone: { id: GUILD_ID },
            cache: new Collection([[ROLE_ID, role]]),
        },
        channels: { fetch: async () => null },
    } as unknown as Guild;

    const makeMember = (userId: string, createdAt: number): GuildMember =>
        ({
            id: userId,
            partial: false,
            user: {
                id: userId,
                username: userId,
                createdTimestamp: createdAt,
                createdAt: new Date(createdAt),
            },
            guild,
            roles: {
                add: async (assigned: { id: string }) => {
                    roleGrants.push(assigned.id);
                },
            },
        }) as unknown as GuildMember;

    const client = {
        user: { id: BOT_ID },
        users: { fetch: async (id: string) => ({ id, username: 'inviter' }) },
        on(event: string, handler: JoinHandler) {
            handlers.set(event, handler);
            return client;
        },
    };

    registerGuildMemberAdd(client as unknown as AppClient, ctx);

    return {
        ctx,
        roleGrants,
        get maxActiveFetches() {
            return maxActiveFetches;
        },
        addInvite(code, uses, inviterId) {
            invites.set(code, { uses, inviterId });
        },
        setUses(code, uses) {
            const invite = invites.get(code);
            if (!invite) throw new Error(`unknown invite ${code}`);
            invite.uses = uses;
        },
        async seedCache() {
            await cacheGuildInvites(guild);
        },
        holdNextFetch() {
            const started = Promise.withResolvers<void>();
            const released = Promise.withResolvers<void>();
            hold = { started, gate: released.promise, armed: true };
            return { started: started.promise, release: () => released.resolve() };
        },
        async emit(userId, createdAt = Date.now() - ONE_YEAR_MS) {
            const handler = handlers.get(Events.GuildMemberAdd);
            if (!handler) throw new Error('GuildMemberAdd handler not registered');
            await handler(makeMember(userId, createdAt));
        },
    };
}

// The handler sleeps INVITE_FETCH_DELAY_MS (2.5s) before diffing; tests don't need it.
const realSleep = Bun.sleep;
beforeAll(() => {
    (Bun as unknown as { sleep: typeof Bun.sleep }).sleep = (async () => {}) as typeof Bun.sleep;
});
afterAll(() => {
    (Bun as unknown as { sleep: typeof Bun.sleep }).sleep = realSleep;
});

beforeEach(() => {
    clearGuildCache(GUILD_ID);
});

describe('guild-member-add native invite attribution', () => {
    it('credits the creator of an unambiguous native invite', async () => {
        const h = createHarness();
        h.addInvite('NATIVE', 4, 'creator1');
        await h.seedCache();
        h.setUses('NATIVE', 5);

        await h.emit('joiner1');

        const tracked = h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1');
        expect(tracked?.status).toBe('pending');
        expect(tracked?.inviterId).toBe('creator1');
        expect(tracked?.inviteCodeUsed).toBe('NATIVE');
        expect(h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'joiner1')?.inviterId).toBe('creator1');
    });

    it('falls back to the cached creator when the live invite no longer exposes one', async () => {
        const h = createHarness();
        h.addInvite('NATIVE', 4, 'creator1');
        await h.seedCache();
        // Live fetch now returns the code without inviter data; the cache still knows the creator.
        h.addInvite('NATIVE', 5, null);

        await h.emit('joiner1');

        expect(h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1')?.inviterId).toBe('creator1');
    });

    it('does not credit a bot-created invite (tracked path owns those)', async () => {
        const h = createHarness();
        h.addInvite('BOTCODE', 4, BOT_ID);
        await h.seedCache();
        h.setUses('BOTCODE', 5);

        await h.emit('joiner1');

        expect(h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1')).toBeNull();
        expect(h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'joiner1')?.inviterId).toBeNull();
    });

    it('does not guess when several invites incremented', async () => {
        const h = createHarness();
        h.addInvite('AAA', 0, 'creatorA');
        h.addInvite('BBB', 0, 'creatorB');
        h.ctx.repos.inviteLabels.upsert(GUILD_ID, 'AAA', 'LabelA', ROLE_ID);
        h.ctx.repos.inviteLabels.upsert(GUILD_ID, 'BBB', 'LabelB', ROLE_ID);
        await h.seedCache();
        h.setUses('AAA', 1);
        h.setUses('BBB', 1);

        await h.emit('joiner1');

        expect(h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1')).toBeNull();
        const history = h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'joiner1');
        expect(history?.inviterId).toBeNull();
        expect(history?.inviteCodeUsed).toBeNull();
        expect(h.roleGrants).toEqual([]);
    });

    it('still credits a tracked bot invite exactly as before', async () => {
        const h = createHarness();
        h.ctx.repos.userInvites.upsert('inviter1', GUILD_ID, 'TRACK');
        h.addInvite('TRACK', 4, BOT_ID);
        await h.seedCache();
        h.setUses('TRACK', 5);

        await h.emit('joiner1');

        const tracked = h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1');
        expect(tracked?.status).toBe('pending');
        expect(tracked?.inviterId).toBe('inviter1');
        expect(tracked?.inviteCodeUsed).toBe('TRACK');
    });

    it('discards tracked attribution when another invite also incremented (ambiguous used code)', async () => {
        const h = createHarness();
        h.ctx.repos.userInvites.upsert('inviter1', GUILD_ID, 'TRACK');
        h.addInvite('TRACK', 4, BOT_ID);
        h.addInvite('NATIVE', 0, 'creator1');
        await h.seedCache();
        h.setUses('TRACK', 5);
        h.setUses('NATIVE', 1);

        await h.emit('joiner1');

        expect(h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1')).toBeNull();
        expect(h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'joiner1')?.inviterId).toBeNull();
    });
});

describe('guild-member-add label role ordering', () => {
    it('withholds the label auto-role from a fake native-attributed join', async () => {
        const h = createHarness();
        h.ctx.repos.guildConfig.set(GUILD_ID, 'min_account_age_days', 30);
        h.ctx.repos.inviteLabels.upsert(GUILD_ID, 'NATIVE', 'YouTube', ROLE_ID);
        h.addInvite('NATIVE', 4, 'creator1');
        await h.seedCache();
        h.setUses('NATIVE', 5);

        await h.emit('fakeUser', Date.now());

        expect(h.roleGrants).toEqual([]);
        const tracked = h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'fakeUser');
        expect(tracked?.status).toBe('flagged');
        expect(tracked?.inviterId).toBe('creator1');
    });

    it('withholds the label auto-role from a suspicious native-attributed rejoin', async () => {
        const h = createHarness();
        h.ctx.repos.joinHistory.record(GUILD_ID, 'returning', 'prevInviter', 'OLD');
        h.ctx.repos.joinHistory.markLeft(GUILD_ID, 'returning');
        h.ctx.repos.inviteLabels.upsert(GUILD_ID, 'NATIVE', 'YouTube', ROLE_ID);
        h.addInvite('NATIVE', 4, 'newInviter');
        await h.seedCache();
        h.setUses('NATIVE', 5);

        await h.emit('returning');

        expect(h.roleGrants).toEqual([]);
        expect(h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'returning')?.status).toBe('flagged');
        const history = h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'returning');
        expect(history?.flaggedAsRejoin).toBe(1);
        expect(history?.inviterId).toBe('newInviter');
    });

    it('applies the label auto-role to an unattributed non-fake join', async () => {
        const h = createHarness();
        h.ctx.repos.inviteLabels.upsert(GUILD_ID, 'NATIVE', 'YouTube', ROLE_ID);
        h.addInvite('NATIVE', 4, BOT_ID);
        await h.seedCache();
        h.setUses('NATIVE', 5);

        await h.emit('joiner1');

        expect(h.roleGrants).toEqual([ROLE_ID]);
        expect(h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1')).toBeNull();
        expect(h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'joiner1')?.inviterId).toBeNull();
    });

    it('applies the label auto-role to a clean attributed join', async () => {
        const h = createHarness();
        h.ctx.repos.inviteLabels.upsert(GUILD_ID, 'NATIVE', 'YouTube', ROLE_ID);
        h.addInvite('NATIVE', 4, 'creator1');
        await h.seedCache();
        h.setUses('NATIVE', 5);

        await h.emit('joiner1');

        expect(h.roleGrants).toEqual([ROLE_ID]);
        expect(h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'joiner1')?.status).toBe('pending');
    });
});

describe('guild-member-add cache refresh on failure', () => {
    it('refreshes the snapshot even when handling throws after the diff', async () => {
        const h = createHarness();
        h.addInvite('AAA', 0, 'creatorA');
        h.addInvite('BBB', 0, 'creatorB');
        await h.seedCache();

        const record = h.ctx.repos.joinHistory.record.bind(h.ctx.repos.joinHistory);
        let failOnce = true;
        h.ctx.repos.joinHistory.record = (guildId, userId, inviterId, inviteCodeUsed) => {
            if (failOnce) {
                failOnce = false;
                throw new Error('simulated failure after snapshot');
            }
            return record(guildId, userId, inviterId, inviteCodeUsed);
        };

        // First join moves AAA then fails; the finally refresh must cache AAA=1.
        h.setUses('AAA', 1);
        await h.emit('first');

        // Second join moves BBB: only correct if the cache was refreshed after the failure.
        h.setUses('BBB', 1);
        await h.emit('second');

        const tracked = h.ctx.repos.trackedJoins.getByInvitee(GUILD_ID, 'second');
        expect(tracked?.inviterId).toBe('creatorB');
        expect(tracked?.inviteCodeUsed).toBe('BBB');
    });
});

describe('guild-member-add per-guild serialization', () => {
    it('never runs two joins from the same guild concurrently', async () => {
        const h = createHarness();
        await h.seedCache();
        const gate = h.holdNextFetch();

        const first = h.emit('u1');
        const second = h.emit('u2');

        await gate.started;
        // Drain pending microtasks: a queued second join would reach its own fetch now.
        for (let i = 0; i < 25; i++) await Promise.resolve();
        expect(h.maxActiveFetches).toBe(1);

        gate.release();
        await Promise.all([first, second]);

        expect(h.maxActiveFetches).toBe(1);
        expect(h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'u1')).not.toBeNull();
        expect(h.ctx.repos.joinHistory.getLatestForUser(GUILD_ID, 'u2')).not.toBeNull();
    });
});
