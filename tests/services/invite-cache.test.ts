import { beforeEach, describe, expect, it } from 'bun:test';
import { Collection, type Guild } from 'discord.js';
import {
    cacheGuildInvites,
    clearGuildCache,
    ensureCachedInvites,
    getCachedInviterId,
    getCachedInvites,
    removeCachedInvite,
    setCachedInvite,
} from '@/services/invite-cache.ts';

interface FakeInvite {
    code: string;
    uses: number | null;
    inviter: { id: string } | null;
    inviterId: string | null;
}

function fakeInvite(code: string, uses: number | null, creator: string | null, liveCreator?: boolean): FakeInvite {
    return {
        code,
        uses,
        inviter: creator && liveCreator !== false ? { id: creator } : null,
        inviterId: creator,
    };
}

function fakeGuild(
    id: string,
    invites: FakeInvite[],
    options: { manageGuild?: boolean; failFetch?: boolean; onFetch?: () => void } = {},
): Guild {
    const manageGuild = options.manageGuild ?? true;
    return {
        id,
        invites: {
            fetch: async () => {
                options.onFetch?.();
                if (options.failFetch) throw new Error('fetch failed');
                return new Collection(invites.map((inv) => [inv.code, inv]));
            },
        },
        members: { me: { permissions: { has: () => manageGuild } } },
    } as unknown as Guild;
}

beforeEach(() => {
    clearGuildCache('g1');
    clearGuildCache('g2');
});

describe('cacheGuildInvites', () => {
    it('stores uses and creators per code', async () => {
        const guild = fakeGuild('g1', [
            fakeInvite('AAA', 3, 'creatorA'),
            fakeInvite('BBB', 0, 'creatorB', false), // Invite.inviter uncached, inviterId still set
            fakeInvite('VANITY', 12, null), // vanity/system invite: no user creator
        ]);
        expect(await cacheGuildInvites(guild)).toBe(true);
        expect(getCachedInvites('g1')?.size).toBe(3);
        expect(getCachedInviterId('g1', 'AAA')).toBe('creatorA');
        expect(getCachedInviterId('g1', 'BBB')).toBe('creatorB');
        expect(getCachedInviterId('g1', 'VANITY')).toBeNull();
        expect(getCachedInvites('g1')?.get('AAA')).toEqual({ uses: 3, inviterId: 'creatorA' });
    });

    it('treats a null uses counter as zero', async () => {
        const guild = fakeGuild('g1', [fakeInvite('AAA', null, 'creatorA')]);
        await cacheGuildInvites(guild);
        expect(getCachedInvites('g1')?.get('AAA')?.uses).toBe(0);
    });

    it('clears the guild snapshot when Manage Guild is missing', async () => {
        await cacheGuildInvites(fakeGuild('g1', [fakeInvite('AAA', 1, 'creatorA')]));
        expect(getCachedInvites('g1')).toBeDefined();
        const noPerms = fakeGuild('g1', [fakeInvite('AAA', 1, 'creatorA')], { manageGuild: false });
        expect(await cacheGuildInvites(noPerms)).toBe(false);
        expect(getCachedInvites('g1')).toBeUndefined();
    });

    it('clears the guild snapshot when the fetch fails', async () => {
        await cacheGuildInvites(fakeGuild('g1', [fakeInvite('AAA', 1, 'creatorA')]));
        expect(await cacheGuildInvites(fakeGuild('g1', [], { failFetch: true }))).toBe(false);
        expect(getCachedInvites('g1')).toBeUndefined();
    });
});

describe('setCachedInvite / removeCachedInvite', () => {
    it('is a no-op when the guild has no cache yet', () => {
        setCachedInvite('g2', 'NEW', 1, 'creatorA');
        expect(getCachedInvites('g2')).toBeUndefined();
    });

    it('upserts uses and creator for a single code', async () => {
        await cacheGuildInvites(fakeGuild('g1', [fakeInvite('AAA', 1, 'creatorA')]));
        setCachedInvite('g1', 'AAA', 2, 'creatorA');
        setCachedInvite('g1', 'NEW', 0, null);
        expect(getCachedInvites('g1')?.get('AAA')).toEqual({ uses: 2, inviterId: 'creatorA' });
        expect(getCachedInvites('g1')?.get('NEW')).toEqual({ uses: 0, inviterId: null });
        expect(getCachedInviterId('g1', 'NEW')).toBeNull();
    });

    it('drops a single code without touching the rest', async () => {
        await cacheGuildInvites(fakeGuild('g1', [fakeInvite('AAA', 1, 'creatorA'), fakeInvite('BBB', 2, 'creatorB')]));
        removeCachedInvite('g1', 'AAA');
        expect(getCachedInviterId('g1', 'AAA')).toBeUndefined();
        expect(getCachedInviterId('g1', 'BBB')).toBe('creatorB');
    });

    it('distinguishes unknown guild/code from a known code with no creator', async () => {
        expect(getCachedInviterId('g1', 'AAA')).toBeUndefined();
        await cacheGuildInvites(fakeGuild('g1', [fakeInvite('VANITY', 1, null)]));
        expect(getCachedInviterId('g1', 'MISSING')).toBeUndefined();
        expect(getCachedInviterId('g1', 'VANITY')).toBeNull();
    });
});

describe('ensureCachedInvites', () => {
    it('returns the existing snapshot without refetching', async () => {
        await cacheGuildInvites(fakeGuild('g1', [fakeInvite('AAA', 1, 'creatorA')]));
        let fetches = 0;
        const guild = fakeGuild('g1', [fakeInvite('AAA', 9, 'someoneElse')], {
            onFetch: () => {
                fetches++;
            },
        });
        const cached = await ensureCachedInvites(guild);
        expect(fetches).toBe(0);
        expect(cached?.get('AAA')).toEqual({ uses: 1, inviterId: 'creatorA' });
    });

    it('rebuilds on demand when the cache is missing', async () => {
        const guild = fakeGuild('g1', [fakeInvite('AAA', 4, 'creatorA')]);
        const cached = await ensureCachedInvites(guild);
        expect(cached?.get('AAA')).toEqual({ uses: 4, inviterId: 'creatorA' });
    });

    it('returns null when the rebuild fails', async () => {
        expect(await ensureCachedInvites(fakeGuild('g1', [], { failFetch: true }))).toBeNull();
    });
});
