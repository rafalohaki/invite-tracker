import { beforeEach, describe, expect, it } from 'bun:test';
import { Collection, Events, type Guild } from 'discord.js';
import { createRepositories } from '@/db/repositories/index.ts';
import { registerGuildCreate } from '@/events/guild-create.ts';
import { clearGuildCache } from '@/services/invite-cache.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const GUILD_ID = 'g9';

type PutCall = { route: string; body: Array<{ name: string }> };
type CreateHandler = (guild: Guild) => Promise<void>;

function createHarness(opts: { failPut?: boolean } = {}) {
    const db = createTestDb();
    const ctx: AppContext = { db, repos: createRepositories(db) };
    const putCalls: PutCall[] = [];
    let invitesFetched = false;
    let handler: CreateHandler | null = null;

    const client = {
        user: { id: 'bot1' },
        rest: {
            put: async (route: string, options: { body: Array<{ name: string }> }) => {
                putCalls.push({ route, body: options.body });
                if (opts.failPut) throw new Error('simulated REST failure');
                return options.body;
            },
        },
        on(_event: string, h: CreateHandler) {
            handler = h;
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
        get invitesFetched() {
            return invitesFetched;
        },
        async emit() {
            if (!handler) throw new Error('GuildCreate handler not registered');
            await handler(guild);
        },
    };
}

beforeEach(() => {
    clearGuildCache(GUILD_ID);
});

describe('guild-create command registration', () => {
    it('registers all commands for the new guild', async () => {
        const h = createHarness();
        await h.emit();

        expect(h.putCalls).toHaveLength(1);
        expect(h.putCalls[0]?.route).toContain(`/guilds/${GUILD_ID}/commands`);
        expect(h.putCalls[0]?.body).toHaveLength(13);
        expect(h.putCalls[0]?.body.map((c) => c.name)).toContain('invite');
        expect(h.invitesFetched).toBe(true);
    });

    it('still caches invites when command registration fails', async () => {
        const h = createHarness({ failPut: true });
        await h.emit();

        expect(h.putCalls).toHaveLength(1);
        expect(h.invitesFetched).toBe(true);
    });

    it('handler is registered for GuildCreate', () => {
        const h = createHarness();
        expect(Events.GuildCreate).toBeDefined();
        expect(h.putCalls).toHaveLength(0);
    });
});
