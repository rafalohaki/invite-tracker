import { beforeEach, describe, expect, test } from 'bun:test';
import { createRepositories } from '@/db/repositories/index.ts';
import { getEventRanking } from '@/services/event-ranking.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G = '111111111111111111';

describe('getEventRanking', () => {
    let repo: ReturnType<typeof createRepositories>['events'];

    beforeEach(() => {
        repo = createRepositories(createTestDb()).events;
    });

    test('returns null for an unknown event or wrong guild', () => {
        expect(getEventRanking(repo, G, '00000000-0000-4000-8000-000000000000')).toBeNull();
    });

    test('contest qualifies top N with deterministic ties', () => {
        const db = createTestDb();
        repo = createRepositories(db).events;
        const event = repo.createEvent(G, {
            name: 'Contest',
            type: 'contest',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 2,
        });
        const insert = db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, ?, ?, 'COD', 'validated', ?)`,
        );
        insert.run(G, 'i1', 'u2', '2026-12-02T00:00:00.000Z');
        insert.run(G, 'i2', 'u2', '2026-12-03T00:00:00.000Z');
        insert.run(G, 'i3', 'u1', '2026-12-04T00:00:00.000Z');
        insert.run(G, 'i4', 'u3', '2026-12-05T00:00:00.000Z');

        const ranking = getEventRanking(repo, G, event.id);
        expect(ranking?.entries.map((e) => [e.rank, e.userId, e.score])).toEqual([
            [1, 'u2', 2],
            [2, 'u1', 1],
            [3, 'u3', 1],
        ]);
        expect(ranking?.qualifiers.map((e) => e.userId)).toEqual(['u2', 'u1']);
    });

    test('milestone qualifies score >= threshold', () => {
        const db = createTestDb();
        repo = createRepositories(db).events;
        const event = repo.createEvent(G, {
            name: 'Milestone',
            type: 'milestone',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            threshold: 2,
        });
        const insert = db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, ?, ?, 'COD', 'validated', ?)`,
        );
        insert.run(G, 'i1', 'u1', '2026-12-02T00:00:00.000Z');
        insert.run(G, 'i2', 'u1', '2026-12-03T00:00:00.000Z');
        insert.run(G, 'i3', 'u2', '2026-12-04T00:00:00.000Z');

        const ranking = getEventRanking(repo, G, event.id);
        expect(ranking?.qualifiers.map((e) => e.userId)).toEqual(['u1']);
    });

    test('custom event uses entries and ignores tracked joins', () => {
        const db = createTestDb();
        repo = createRepositories(db).events;
        const event = repo.createEvent(G, {
            name: 'Custom',
            type: 'custom',
            startsAt: '2026-12-01T00:00:00.000Z',
            endsAt: '2026-12-31T00:00:00.000Z',
            topN: 1,
        });
        db.run(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, 'i1', 'u9', 'COD', 'validated', '2026-12-02T00:00:00.000Z')`,
            [G],
        );
        repo.upsertEntry(event.id, 'u1', 5, null);
        repo.upsertEntry(event.id, 'u2', 7, null);

        const ranking = getEventRanking(repo, G, event.id);
        expect(ranking?.entries.map((e) => e.userId)).toEqual(['u2', 'u1']);
        expect(ranking?.qualifiers.map((e) => e.userId)).toEqual(['u2']);
    });
});
