import { describe, expect, it } from 'bun:test';
import {
    checkSingleInvite,
    findUsedCodeAcrossAll,
    findUsedInviteAndStale,
    resolveNativeAttribution,
    type UsedCodeResult,
} from '@/services/invite-attribution.ts';
import type { CachedInvite } from '@/services/invite-cache.ts';
import type { UserInviteRow } from '@/types/db.ts';

function ui(userId: string, code: string): UserInviteRow {
    return {
        userId,
        guildId: 'g1',
        inviteCode: code,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
    };
}

function ci(uses: number, inviterId: string | null = null): CachedInvite {
    return { uses, inviterId };
}

const LOG = '[test]';

describe('checkSingleInvite', () => {
    it('marks invite as stale when not in currentUses', () => {
        const result = checkSingleInvite(ui('userA', 'AAA'), new Map(), new Map([['AAA', ci(3)]]), LOG);
        expect(result.isStale).toBe(true);
        expect(result.usageIncreased).toBe(false);
    });

    it('detects usage increase against cache', () => {
        const result = checkSingleInvite(ui('userA', 'AAA'), new Map([['AAA', 5]]), new Map([['AAA', ci(3)]]), LOG);
        expect(result.isStale).toBe(false);
        expect(result.usageIncreased).toBe(true);
        expect(result.delta).toBe(2);
    });

    it('no usage increase when current equals cache', () => {
        const result = checkSingleInvite(ui('userA', 'AAA'), new Map([['AAA', 3]]), new Map([['AAA', ci(3)]]), LOG);
        expect(result.usageIncreased).toBe(false);
        expect(result.delta).toBe(0);
    });

    it('does not attribute when the cache is missing the code (lifetime uses are not a diff)', () => {
        const result = checkSingleInvite(ui('userA', 'AAA'), new Map([['AAA', 4]]), new Map(), LOG);
        expect(result.usageIncreased).toBe(false);
        expect(result.delta).toBe(0);
    });

    it('does not attribute when cache missing and current=0', () => {
        const result = checkSingleInvite(ui('userA', 'AAA'), new Map([['AAA', 0]]), new Map(), LOG);
        expect(result.usageIncreased).toBe(false);
    });
});

describe('findUsedInviteAndStale', () => {
    it('returns null attribution when currentUses is null', () => {
        const r = findUsedInviteAndStale(null, new Map([['AAA', ci(0)]]), [ui('userA', 'AAA')], LOG);
        expect(r.attribution).toBeNull();
        expect(r.staleInviteCodes).toEqual([]);
    });

    it('returns null attribution when cachedUses is null', () => {
        const r = findUsedInviteAndStale(new Map([['AAA', 1]]), null, [ui('userA', 'AAA')], LOG);
        expect(r.attribution).toBeNull();
    });

    it('clear single attribution when exactly one invite increased', () => {
        const current = new Map([
            ['AAA', 5],
            ['BBB', 2],
        ]);
        const cached = new Map([
            ['AAA', ci(4)],
            ['BBB', ci(2)],
        ]);
        const r = findUsedInviteAndStale(current, cached, [ui('userA', 'AAA'), ui('userB', 'BBB')], LOG);
        expect(r.attribution).toEqual({ inviterId: 'userA', inviteCode: 'AAA', delta: 1 });
        expect(r.ambiguous).toBe(false);
    });

    it('still attributes a single candidate whose counter jumped by more than one', () => {
        const current = new Map([['AAA', 7]]);
        const cached = new Map([['AAA', ci(4)]]);
        const r = findUsedInviteAndStale(current, cached, [ui('userA', 'AAA')], LOG);
        expect(r.attribution).toEqual({ inviterId: 'userA', inviteCode: 'AAA', delta: 3 });
        expect(r.ambiguous).toBe(false);
    });

    it('refuses to guess when two tracked invites increased', () => {
        const current = new Map([
            ['AAA', 5],
            ['BBB', 3],
        ]);
        const cached = new Map([
            ['AAA', ci(4)],
            ['BBB', ci(2)],
        ]);
        const r = findUsedInviteAndStale(current, cached, [ui('userA', 'AAA'), ui('userB', 'BBB')], LOG);
        expect(r.ambiguous).toBe(true);
        expect(r.attribution).toBeNull();
    });

    it('keeps stale purge while refusing ambiguous attribution', () => {
        const current = new Map([
            ['AAA', 5],
            ['BBB', 3],
        ]);
        const cached = new Map([
            ['AAA', ci(4)],
            ['BBB', ci(2)],
            ['ZZZ', ci(1)],
        ]);
        const r = findUsedInviteAndStale(
            current,
            cached,
            [ui('userA', 'AAA'), ui('userB', 'BBB'), ui('userZ', 'ZZZ')],
            LOG,
        );
        expect(r.ambiguous).toBe(true);
        expect(r.attribution).toBeNull();
        expect(r.staleInviteCodes).toEqual(['ZZZ']);
    });

    it('collects stale codes (no longer present in currentUses)', () => {
        const current = new Map([['AAA', 5]]);
        const cached = new Map([
            ['AAA', ci(4)],
            ['ZZZ', ci(1)],
        ]);
        const r = findUsedInviteAndStale(current, cached, [ui('userA', 'AAA'), ui('userZ', 'ZZZ')], LOG);
        expect(r.attribution?.inviteCode).toBe('AAA');
        expect(r.staleInviteCodes).toEqual(['ZZZ']);
    });

    it('returns null attribution when no tracked invite increased', () => {
        const current = new Map([['AAA', 5]]);
        const cached = new Map([['AAA', ci(5)]]);
        const r = findUsedInviteAndStale(current, cached, [ui('userA', 'AAA')], LOG);
        expect(r.attribution).toBeNull();
        expect(r.staleInviteCodes).toEqual([]);
    });

    it('handles empty tracked-invites list', () => {
        const r = findUsedInviteAndStale(new Map(), new Map(), [], LOG);
        expect(r.attribution).toBeNull();
        expect(r.staleInviteCodes).toEqual([]);
    });

    it('all-stale: every tracked invite gone from Discord', () => {
        const r = findUsedInviteAndStale(
            new Map(),
            new Map([
                ['AAA', ci(1)],
                ['BBB', ci(2)],
            ]),
            [ui('userA', 'AAA'), ui('userB', 'BBB')],
            LOG,
        );
        expect(r.attribution).toBeNull();
        expect(r.staleInviteCodes.sort()).toEqual(['AAA', 'BBB']);
    });
});

describe('findUsedCodeAcrossAll', () => {
    it('returns null when either map is missing', () => {
        expect(findUsedCodeAcrossAll(null, new Map())).toBeNull();
        expect(findUsedCodeAcrossAll(new Map(), null)).toBeNull();
    });

    it('detects the single incremented code (any invite, not just tracked)', () => {
        const current = new Map([
            ['AAA', 5],
            ['BBB', 3],
        ]);
        const cached = new Map([
            ['AAA', ci(5)],
            ['BBB', ci(2)],
        ]);
        expect(findUsedCodeAcrossAll(current, cached)).toEqual({
            code: 'BBB',
            ambiguous: false,
            candidateCodes: ['BBB'],
        });
    });

    it('ignores a new code with uses > 0 when the cache is missing it (lifetime uses may predate this join)', () => {
        const current = new Map([['NEW', 1]]);
        const cached = new Map<string, CachedInvite>();
        expect(findUsedCodeAcrossAll(current, cached)).toBeNull();
    });

    it('ignores a new code with zero uses', () => {
        const current = new Map([['NEW', 0]]);
        expect(findUsedCodeAcrossAll(current, new Map())).toBeNull();
    });

    it('reports every candidate when multiple codes incremented', () => {
        const current = new Map([
            ['AAA', 2],
            ['BBB', 2],
        ]);
        const cached = new Map([
            ['AAA', ci(1)],
            ['BBB', ci(1)],
        ]);
        const r = findUsedCodeAcrossAll(current, cached);
        expect(r?.ambiguous).toBe(true);
        expect(r?.candidateCodes.sort()).toEqual(['AAA', 'BBB']);
    });

    it('returns null when nothing changed', () => {
        const same = new Map([['AAA', 4]]);
        const cached = new Map([['AAA', ci(4)]]);
        expect(findUsedCodeAcrossAll(same, cached)).toBeNull();
    });
});

describe('resolveNativeAttribution', () => {
    const code = (value: string, ambiguous = false): UsedCodeResult => ({
        code: value,
        ambiguous,
        candidateCodes: [value],
    });

    it('credits the live creator via Invite.inviter', () => {
        const r = resolveNativeAttribution(
            code('NATIVE'),
            new Map([['NATIVE', { inviter: { id: 'creator1' }, inviterId: null }]]),
            () => null,
            'joiner',
            'bot',
        );
        expect(r).toEqual({ inviterId: 'creator1', inviteCode: 'NATIVE' });
    });

    it('falls back to Invite.inviterId when the user object is not cached', () => {
        const r = resolveNativeAttribution(
            code('NATIVE'),
            new Map([['NATIVE', { inviter: null, inviterId: 'creator2' }]]),
            () => null,
            'joiner',
            'bot',
        );
        expect(r).toEqual({ inviterId: 'creator2', inviteCode: 'NATIVE' });
    });

    it('uses the cached creator when the live invite is gone', () => {
        const r = resolveNativeAttribution(code('NATIVE'), new Map(), () => 'creator3', 'joiner', 'bot');
        expect(r).toEqual({ inviterId: 'creator3', inviteCode: 'NATIVE' });
    });

    it('prefers the live creator over the cached one', () => {
        const r = resolveNativeAttribution(
            code('NATIVE'),
            new Map([['NATIVE', { inviter: { id: 'liveCreator' } }]]),
            () => 'staleCacheCreator',
            'joiner',
            'bot',
        );
        expect(r?.inviterId).toBe('liveCreator');
    });

    it('returns null when neither live nor cached creator exists (vanity/system)', () => {
        const r = resolveNativeAttribution(
            code('NATIVE'),
            new Map([['NATIVE', { inviter: null, inviterId: null }]]),
            () => null,
            'joiner',
            'bot',
        );
        expect(r).toBeNull();
    });

    it('returns null for an ambiguous used code even when a creator is known', () => {
        const r = resolveNativeAttribution(
            code('NATIVE', true),
            new Map([['NATIVE', { inviterId: 'creator1' }]]),
            () => 'creator2',
            'joiner',
            'bot',
        );
        expect(r).toBeNull();
    });

    it('returns null without a used code', () => {
        expect(
            resolveNativeAttribution(
                null,
                new Map([['NATIVE', { inviterId: 'creator1' }]]),
                () => 'creator2',
                'joiner',
                'bot',
            ),
        ).toBeNull();
    });

    it('never credits a bot-created invite', () => {
        const r = resolveNativeAttribution(
            code('BOTCODE'),
            new Map([['BOTCODE', { inviterId: 'bot' }]]),
            () => null,
            'joiner',
            'bot',
        );
        expect(r).toBeNull();
    });

    it('never credits the joining user (self-invite)', () => {
        const r = resolveNativeAttribution(
            code('NATIVE'),
            new Map([['NATIVE', { inviterId: 'joiner' }]]),
            () => null,
            'joiner',
            'bot',
        );
        expect(r).toBeNull();
    });

    it('works without a known bot id (pre-ready client)', () => {
        const r = resolveNativeAttribution(
            code('NATIVE'),
            new Map([['NATIVE', { inviterId: 'creator1' }]]),
            () => null,
            'joiner',
            null,
        );
        expect(r?.inviterId).toBe('creator1');
    });
});
