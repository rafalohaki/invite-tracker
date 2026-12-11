import { beforeEach, describe, expect, it } from 'bun:test';
import { BonusInvitesRepository } from '@/db/repositories/bonus-invites.ts';
import { TrackedJoinsRepository } from '@/db/repositories/tracked-joins.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

describe('TrackedJoinsRepository', () => {
    let repo: TrackedJoinsRepository;

    beforeEach(() => {
        repo = new TrackedJoinsRepository(createTestDb());
    });

    it('upsertPending creates a row and refreshes attribution while it is still pending', () => {
        repo.upsertPending('g1', 'invitee1', 'inviter1', 'CODE');
        let row = repo.getPending('g1', 'invitee1');
        expect(row?.status).toBe('pending');

        // Still pending, so a re-join refreshes the attributed inviter/code.
        repo.upsertPending('g1', 'invitee1', 'inviter2', 'CODE2');
        row = repo.getPending('g1', 'invitee1');
        expect(row?.inviterId).toBe('inviter2');
        expect(row?.inviteCodeUsed).toBe('CODE2');
        expect(row?.status).toBe('pending');
    });

    it('upsert never resets a validated row', () => {
        repo.upsertPending('g1', 'invitee1', 'inviter1', 'CODE');
        const [candidate] = repo.findCandidatesForValidation(new Date().toISOString());
        repo.bulkUpdateStatus([
            {
                id: candidate!.id,
                status: 'validated',
                validationTime: new Date().toISOString(),
                leaveTime: null,
            },
        ]);

        repo.upsertPending('g1', 'invitee1', 'inviter2', 'CODE2');
        let row = repo.getByInvitee('g1', 'invitee1');
        expect(row?.status).toBe('validated');
        expect(row?.inviterId).toBe('inviter1');
        expect(row?.inviteCodeUsed).toBe('CODE');
        expect(row?.validationTimestamp).not.toBeNull();

        repo.upsertWithStatus('g1', 'invitee1', 'inviter3', 'CODE3', 'flagged');
        row = repo.getByInvitee('g1', 'invitee1');
        expect(row?.status).toBe('validated');
        expect(row?.inviterId).toBe('inviter1');
    });

    it('upsert never resets a flagged or left_early row', () => {
        repo.upsertWithStatus('g1', 'flagged1', 'inviter1', 'A', 'flagged');
        repo.upsertWithStatus('g1', 'left1', 'inviter1', 'B', 'left_early');
        repo.upsertPending('g1', 'flagged1', 'inviter2', 'C');
        repo.upsertPending('g1', 'left1', 'inviter2', 'D');
        expect(repo.getByInvitee('g1', 'flagged1')?.status).toBe('flagged');
        expect(repo.getByInvitee('g1', 'flagged1')?.inviterId).toBe('inviter1');
        expect(repo.getByInvitee('g1', 'left1')?.status).toBe('left_early');
        expect(repo.getByInvitee('g1', 'left1')?.inviterId).toBe('inviter1');
    });

    it('upsertWithStatus can still flag a pending row', () => {
        repo.upsertPending('g1', 'i1', 'inviter1', 'A');
        repo.upsertWithStatus('g1', 'i1', 'inviter1', 'A', 'flagged');
        expect(repo.getByInvitee('g1', 'i1')?.status).toBe('flagged');
    });

    it('markLeftEarly only updates pending rows', () => {
        repo.upsertPending('g1', 'invitee1', 'inviter1', 'CODE');
        const changes = repo.markLeftEarly('g1', 'invitee1');
        expect(changes).toBe(1);
        // Calling again does nothing — status is now 'left_early', not pending.
        expect(repo.markLeftEarly('g1', 'invitee1')).toBe(0);
    });

    it('countByStatus respects guild + inviter + status scope', () => {
        repo.upsertPending('g1', 'i1', 'inviter1', 'A');
        repo.upsertPending('g1', 'i2', 'inviter1', 'B');
        repo.upsertPending('g1', 'i3', 'inviter2', 'C');
        repo.upsertPending('g2', 'i4', 'inviter1', 'D');
        expect(repo.countByStatus('g1', 'inviter1', 'pending')).toBe(2);
        expect(repo.countByStatus('g1', 'inviter2', 'pending')).toBe(1);
        expect(repo.countByStatus('g1', 'inviter1', 'validated')).toBe(0);
        expect(repo.countByStatus('g2', 'inviter1', 'pending')).toBe(1);
    });

    it('bulkUpdateStatus moves pending rows to validated/left_early in a single txn', () => {
        repo.upsertPending('g1', 'i1', 'inv1', 'A');
        repo.upsertPending('g1', 'i2', 'inv1', 'B');
        const candidates = repo.findCandidatesForValidation(new Date().toISOString());
        repo.bulkUpdateStatus(
            candidates.map((c, idx) => ({
                id: c.id,
                status: idx === 0 ? ('validated' as const) : ('left_early' as const),
                validationTime: idx === 0 ? new Date().toISOString() : null,
                leaveTime: idx === 0 ? null : new Date().toISOString(),
            })),
        );
        expect(repo.countByStatus('g1', 'inv1', 'validated')).toBe(1);
        expect(repo.countByStatus('g1', 'inv1', 'left_early')).toBe(1);
    });

    it('countPendingInWindow counts only pending rows inside [from, to)', () => {
        const db = (repo as unknown as { db: ReturnType<typeof createTestDb> }).db;
        const insert = db.prepare(
            `INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status, joinTimestamp)
             VALUES (?, ?, 'inv1', 'C', ?, ?)`,
        );
        insert.run('g1', 'inWindow', 'pending', '2026-11-02T00:00:00.000Z');
        insert.run('g1', 'atStart', 'pending', '2026-11-01T00:00:00.000Z');
        insert.run('g1', 'atEnd', 'pending', '2026-11-30T00:00:00.000Z');
        insert.run('g1', 'before', 'pending', '2026-10-31T23:59:59.000Z');
        insert.run('g1', 'validated', 'validated', '2026-11-05T00:00:00.000Z');
        insert.run('g2', 'otherGuild', 'pending', '2026-11-05T00:00:00.000Z');

        expect(repo.countPendingInWindow('g1', '2026-11-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z')).toBe(2);
        // Exclusive end: a row exactly at `to` is not in [from, to).
        expect(repo.countPendingInWindow('g1', '2026-11-15T00:00:00.000Z', '2026-11-30T00:00:00.000Z')).toBe(0);
        expect(repo.countPendingInWindow('g2', '2026-11-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z')).toBe(1);
        expect(repo.countPendingInWindow('g-empty', '2026-11-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z')).toBe(0);
    });

    it('getLeaderboard sorts by count desc and respects limit', () => {
        const promote = (inviter: string, n: number) => {
            for (let i = 0; i < n; i++) {
                const invitee = `${inviter}-i${i}`;
                repo.upsertPending('g1', invitee, inviter, `C${i}`);
            }
        };
        promote('top', 5);
        promote('mid', 3);
        promote('low', 1);
        // Promote all pending rows to validated.
        const candidates = repo.findCandidatesForValidation(new Date().toISOString());
        repo.bulkUpdateStatus(
            candidates.map((c) => ({
                id: c.id,
                status: 'validated' as const,
                validationTime: new Date().toISOString(),
                leaveTime: null,
            })),
        );
        const board = repo.getLeaderboard('g1', 10, 'all');
        expect(board.map((r) => r.inviterId)).toEqual(['top', 'mid', 'low']);
        expect(board.map((r) => r.count)).toEqual([5, 3, 1]);
    });

    it('listLeaderboardBreakdown keeps validated/bonus split and includes bonus-only users', () => {
        const db = createTestDb();
        const joins = new TrackedJoinsRepository(db);
        const bonus = new BonusInvitesRepository(db);
        joins.upsertPending('g1', 'i1', 'alice', 'A');
        joins.upsertPending('g1', 'i2', 'alice', 'A');
        joins.upsertPending('g1', 'i3', 'bob', 'B');
        const candidates = joins.findCandidatesForValidation(new Date().toISOString());
        joins.bulkUpdateStatus(
            candidates.map((c) => ({
                id: c.id,
                status: 'validated' as const,
                validationTime: new Date().toISOString(),
                leaveTime: null,
            })),
        );
        bonus.adjust('g1', 'alice', 3);
        bonus.adjust('g1', 'carol', 4); // bonus-only: no invite row
        bonus.adjust('g1', 'dave', -2); // net <= 0: hidden

        const rows = joins.listLeaderboardBreakdown('g1', 10);
        expect(rows.map((r) => [r.inviterId, r.validated, r.bonus, r.count])).toEqual([
            ['alice', 2, 3, 5],
            ['carol', 0, 4, 4],
            ['bob', 1, 0, 1],
        ]);
    });

    it('getLeaderboard period:week excludes rows older than 7 days', () => {
        // Backdate by editing joinTimestamp directly — bun:sqlite raw exec is fine in tests.
        repo.upsertPending('g1', 'iOld', 'inviterA', 'OLD');
        repo.upsertPending('g1', 'iNew', 'inviterA', 'NEW');
        const candidates = repo.findCandidatesForValidation(new Date().toISOString());
        repo.bulkUpdateStatus(
            candidates.map((c) => ({
                id: c.id,
                status: 'validated' as const,
                validationTime: new Date().toISOString(),
                leaveTime: null,
            })),
        );
        // Push iOld's joinTimestamp 30 days into the past.
        const db = (repo as unknown as { db: ReturnType<typeof createTestDb> }).db;
        db.run(
            "UPDATE TrackedJoins SET joinTimestamp = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days') WHERE inviteeId = 'iOld'",
        );
        const weekly = repo.getLeaderboard('g1', 10, 'week');
        expect(weekly).toEqual([{ inviterId: 'inviterA', count: 1 }]);
    });
    describe('lookup helpers', () => {
        it('getByInvitee returns the row regardless of status', () => {
            repo.upsertWithStatus('g1', 'invitee1', 'inviter1', 'CODE', 'flagged');
            const row = repo.getByInvitee('g1', 'invitee1');
            expect(row?.inviterId).toBe('inviter1');
            expect(row?.status).toBe('flagged');
            expect(repo.getByInvitee('g1', 'nobody')).toBeNull();
        });

        it('listByInviter returns newest first, capped by limit', () => {
            repo.upsertPending('g1', 'i1', 'inviterA', 'C1');
            repo.upsertPending('g1', 'i2', 'inviterA', 'C2');
            repo.upsertPending('g1', 'i3', 'inviterB', 'C3');
            const rows = repo.listByInviter('g1', 'inviterA', 10);
            expect(rows.map((r) => r.inviteeId).sort()).toEqual(['i1', 'i2']);
            expect(repo.listByInviter('g1', 'inviterA', 1).length).toBe(1);
            // Same-second inserts tie on joinTimestamp; id DESC breaks the tie -> newest first.
            expect(repo.listByInviter('g1', 'inviterA', 10)[0]?.inviteeId).toBe('i2');
        });

        it('statusTotals aggregates per status with zeros for absent statuses', () => {
            repo.upsertWithStatus('g1', 'i1', 'a', 'C', 'validated');
            repo.upsertWithStatus('g1', 'i2', 'a', 'C', 'validated');
            repo.upsertWithStatus('g1', 'i3', 'b', 'C', 'flagged');
            repo.upsertPending('g1', 'i4', 'b', 'C');
            expect(repo.statusTotals('g1')).toEqual({ pending: 1, validated: 2, left_early: 0, flagged: 1 });
            expect(repo.statusTotals('g-empty')).toEqual({ pending: 0, validated: 0, left_early: 0, flagged: 0 });
        });
    });
});
