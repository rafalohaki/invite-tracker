import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { Collection, Events, type Guild } from 'discord.js';
import { createRepositories } from '@/db/repositories/index.ts';
import { registerGuildCreate } from '@/events/guild-create.ts';
import { clearGuildCache } from '@/services/invite-cache.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const GUILD_ID = 'g9';

type PutCall = { route: string; body: Array<{ name: string }> };
type GuildHandler = (guild: Guild) => Promise<void>;

function createHarness(opts: { failPutTimes?: number; noUser?: boolean } = {}) {
    const db = createTestDb();
    const ctx: AppContext = { db, repos: createRepositories(db) };
    const putCalls: PutCall[] = [];
    let invitesFetched = false;
    let failuresLeft = opts.failPutTimes ?? 0;
    const handlers = new Map<string, GuildHandler>();

    const client = {
        user: opts.noUser ? null : { id: 'bot1' },
        rest: {
            put: async (route: string, options: { body: Array<{ name: string }> }) => {
                putCalls.push({ route, body: options.body });
                if (failuresLeft > 0) {
                    failuresLeft--;
                    throw new Error('simulated REST failure');
                }
                return options.body;
            },
        },
        on(event: string, h: GuildHandler) {
            handlers.set(event, h);
            return client;
        },
    };

    registerGuildCreate(client as unknown as AppClient, ctx);

    const guild = {
        id: GUILD_ID,
        name: 'Test Guild',
        memberCount: 42,
        invites: {
            fetch: async () => {
                invitesFetched = true;
                return new Collection();
            },
        },
        members: {
            me: { permissions: { has: () => true } },
        },
    } as unknown as Guild;

    return {
        putCalls,
        handlers,
        get invitesFetched() {
            return invitesFetched;
        },
        async emit(event: string) {
            const handler = handlers.get(event);
            if (!handler) throw new Error(`handler not registered for ${event}`);
            await handler(guild);
        },
    };
}

// Registration retries sleep between attempts; tests don't need the real delay.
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

describe('guild-create command registration', () => {
    it('registers all commands for the new guild', async () => {
        const h = createHarness();
        await h.emit(Events.GuildCreate);

        expect(h.putCalls).toHaveLength(1);
        expect(h.putCalls[0]?.route).toContain(`/guilds/${GUILD_ID}/commands`);
        expect(h.putCalls[0]?.body).toHaveLength(13);
        expect(h.putCalls[0]?.body.map((c) => c.name)).toContain('invite');
        expect(h.invitesFetched).toBe(true);
    });

    it('registers all commands on GuildAvailable', async () => {
        const h = createHarness();
        await h.emit(Events.GuildAvailable);

        expect(h.putCalls).toHaveLength(1);
        expect(h.putCalls[0]?.body).toHaveLength(13);
        expect(h.invitesFetched).toBe(true);
    });

    it('retries once after a transient REST failure', async () => {
        const h = createHarness({ failPutTimes: 1 });
        await h.emit(Events.GuildCreate);

        expect(h.putCalls).toHaveLength(2);
        expect(h.invitesFetched).toBe(true);
    });

    it('still caches invites when command registration ultimately fails', async () => {
        const h = createHarness({ failPutTimes: 99 });
        await h.emit(Events.GuildCreate);

        expect(h.putCalls).toHaveLength(2);
        expect(h.invitesFetched).toBe(true);
    });

    it('skips registration without a client user but still caches invites', async () => {
        const h = createHarness({ noUser: true });
        await h.emit(Events.GuildCreate);

        expect(h.putCalls).toHaveLength(0);
        expect(h.invitesFetched).toBe(true);
    });
});
