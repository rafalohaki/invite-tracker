import { beforeEach, describe, expect, test } from 'bun:test';
import { createRepositories } from '@/db/repositories/index.ts';
import { announceEventEnded, announceEventStarted } from '@/services/event-announcer.ts';
import type { EventRow } from '@/types/db.ts';
import type { AppClient } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G = '111111111111111111';
const CHANNEL = '123456789012345678';

interface Sent {
    content: string;
    allowedMentions?: { parse: string[] };
}

function clientWithChannel(sent: Sent[]): AppClient {
    const channel = {
        isTextBased: () => true,
        send: async (payload: Sent) => {
            sent.push(payload);
        },
    };
    return {
        channels: { fetch: async () => channel },
        guilds: { cache: new Map(), fetch: async () => null },
    } as unknown as AppClient;
}

describe('event announcer', () => {
    let event: EventRow;

    beforeEach(() => {
        const repo = createRepositories(createTestDb()).events;
        event = repo.createEvent(G, {
            name: 'Letni konkurs',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 3,
            announceChannelId: CHANNEL,
        });
    });

    test('sends English start and end without mentions', async () => {
        const sent: Sent[] = [];
        const client = clientWithChannel(sent);
        expect(await announceEventStarted(client, event, 'en')).toBe(true);
        expect(await announceEventEnded(client, event, 'en')).toBe(true);
        expect(sent).toHaveLength(2);
        expect(sent[0]?.content).toContain('Letni konkurs');
        expect(sent[0]?.allowedMentions).toEqual({ parse: [] });
        expect(sent[1]?.content).toContain('ended');
    });

    test('sends Polish text for the pl locale', async () => {
        const sent: Sent[] = [];
        const client = clientWithChannel(sent);
        expect(await announceEventStarted(client, event, 'pl')).toBe(true);
        expect(sent[0]?.content).toContain('wystartował');
    });

    test('missing channel is a silent no-op success', async () => {
        const repo = createRepositories(createTestDb()).events;
        const noChannel = repo.createEvent(G, {
            name: 'Silent',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 1,
        });
        const sent: Sent[] = [];
        expect(await announceEventStarted(clientWithChannel(sent), noChannel, 'en')).toBe(true);
        expect(sent).toHaveLength(0);
    });
});
