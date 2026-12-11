import { beforeEach, describe, expect, jest, test } from 'bun:test';
import { INITIAL_VALIDATION_DELAY_MS } from '@/config/constants.ts';
import { env } from '@/config/env.ts';
import { createRepositories } from '@/db/repositories/index.ts';
import { startValidationScheduler } from '@/services/validation.ts';
import type { TrackedJoinRow } from '@/types/db.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G = '111111111111111111';
const INTERVAL_MS = env.VALIDATION_CHECK_INTERVAL_MINUTES * 60_000;

function pendingRow(): TrackedJoinRow {
    return {
        id: 1,
        guildId: G,
        inviteeId: 'invitee1',
        inviterId: 'inviter1',
        inviteCodeUsed: 'CODE',
        joinTimestamp: '2026-12-01T00:00:00.000Z',
        status: 'pending',
        validationTimestamp: null,
        leaveTimestamp: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
    };
}

describe('startValidationScheduler', () => {
    let ctx: AppContext;
    let client: AppClient;
    let scans: number;
    let memberFetch: { promise: Promise<Map<string, unknown>>; resolve: (value: Map<string, unknown>) => void };

    beforeEach(() => {
        const db = createTestDb();
        ctx = { db, repos: createRepositories(db) };

        scans = 0;
        // One candidate forces the pass into the member-presence await, where it can hang.
        ctx.repos.trackedJoins.findCandidatesForGuild = () => {
            scans++;
            return [pendingRow()];
        };

        memberFetch = Promise.withResolvers<Map<string, unknown>>();
        const guild = { id: G, members: { fetch: () => memberFetch.promise } };
        client = { guilds: { cache: new Map([[G, guild]]) } } as unknown as AppClient;
    });

    test('skips overlapping ticks while a pass is still running', async () => {
        jest.useFakeTimers();
        try {
            const handle = startValidationScheduler(client, ctx);
            jest.advanceTimersByTime(INITIAL_VALIDATION_DELAY_MS);
            expect(scans).toBe(1);

            // The first pass is still awaiting Discord; a periodic tick must not start a second.
            jest.advanceTimersByTime(INTERVAL_MS);
            expect(scans).toBe(1);
            jest.advanceTimersByTime(INTERVAL_MS);
            expect(scans).toBe(1);

            memberFetch.resolve(new Map());
            for (let i = 0; i < 20; i++) await Promise.resolve();
            expect(scans).toBe(1);

            // Guard clears once the pass settles: the next tick runs normally.
            jest.advanceTimersByTime(INTERVAL_MS);
            expect(scans).toBe(2);
            handle.cancel();
        } finally {
            jest.useRealTimers();
        }
    });

    test('cancel clears the initial timeout and the interval', () => {
        jest.useFakeTimers();
        try {
            const handle = startValidationScheduler(client, ctx);
            handle.cancel();
            jest.advanceTimersByTime(INITIAL_VALIDATION_DELAY_MS + INTERVAL_MS);
            expect(scans).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });
});
