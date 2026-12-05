import { beforeEach, describe, expect, test } from 'bun:test';
import { createRepositories } from '@/db/repositories/index.ts';
import { updateGuildRanking } from '@/services/ranking-channel.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G = '111111111111111111';
const CHANNEL = '123456789012345678';

describe('ranking channel', () => {
    let ctx: AppContext;
    let sent: number;
    let edited: number;
    let messageExists: boolean;

    function client(): AppClient {
        const message = {
            edit: async () => {
                edited++;
            },
        };
        const channel = {
            isTextBased: () => true,
            send: async () => {
                sent++;
                messageExists = true;
                return { id: 'm1' };
            },
            messages: {
                fetch: async () => (messageExists ? message : null),
            },
        };
        const guild = { id: G, name: 'Guild' };
        return {
            guilds: { cache: new Map([[G, guild]]), fetch: async () => guild },
            channels: { fetch: async () => channel },
        } as unknown as AppClient;
    }

    beforeEach(() => {
        const db = createTestDb();
        ctx = { db, repos: createRepositories(db) };
        sent = 0;
        edited = 0;
        messageExists = false;
    });

    test('creates the ranking message once and edits it afterwards', async () => {
        expect(await updateGuildRanking(client(), ctx, G, CHANNEL, null)).toBe(true);
        expect(sent).toBe(1);
        expect(ctx.repos.guildConfig.getOrDefault(G).ranking_message_id).toBe('m1');

        expect(await updateGuildRanking(client(), ctx, G, CHANNEL, 'm1')).toBe(true);
        expect(sent).toBe(1);
        expect(edited).toBe(1);
    });

    test('returns false when the channel is missing', async () => {
        const bad = {
            guilds: { cache: new Map([[G, { id: G, name: 'Guild' }]]), fetch: async () => null },
            channels: { fetch: async () => null },
        } as unknown as AppClient;
        expect(await updateGuildRanking(bad, ctx, G, CHANNEL, null)).toBe(false);
    });
});
