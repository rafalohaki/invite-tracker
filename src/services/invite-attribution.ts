import type { CachedInvite } from '@/services/invite-cache.ts';
import type { UserInviteRow } from '@/types/db.ts';
import { logDebug, logInfo, logWarn } from '@/utils/logger.ts';

export interface Attribution {
    inviterId: string;
    inviteCode: string;
    delta: number;
}

/** Attribution resolved from a native (non-bot-generated) invite's creator. */
export interface NativeAttribution {
    inviterId: string;
    inviteCode: string;
}

export interface AttributionResult {
    attribution: Attribution | null;
    staleInviteCodes: string[];
    ambiguous: boolean;
}

interface SingleInviteCheck {
    isStale: boolean;
    usageIncreased: boolean;
    delta: number;
    inviterId: string;
    inviteCode: string;
}

export interface UsedCodeResult {
    code: string;
    ambiguous: boolean;
    /** Every code whose counter moved — kept for diagnostics when ambiguous. */
    candidateCodes: string[];
}

/**
 * The subset of a Discord invite needed to resolve its creator. `Invite` satisfies it.
 */
export interface NativeInviteInfo {
    inviter?: { id: string } | null;
    inviterId?: string | null;
}

/** Cached-use map keyed by invite code (current Discord state). */
export type UsesMap = ReadonlyMap<string, number>;
/** Cached invite records keyed by invite code (last observed state). */
export type CachedInvitesMap = ReadonlyMap<string, CachedInvite>;

/**
 * Detect which invite code (ANY guild invite, not just bot-tracked ones) was used,
 * by diffing current vs cached use counts. Powers invite-label source tracking,
 * auto-roles and native-creator credit, which apply to arbitrary codes.
 *
 * A code is a candidate only when its count increased versus the cached snapshot.
 * A code missing from the cache is never a candidate: its lifetime `uses` may have
 * accumulated long before this join (e.g. when seeding was missed), so treating it
 * as the used code would guess. Genuinely new invites are seeded with `uses: 0` by
 * the InviteCreate handler, so created-and-used codes still diff correctly.
 * Multiple candidates are returned with `ambiguous: true`; callers MUST NOT use an
 * ambiguous result for label roles or inviter credit (the ambiguous case only
 * supports diagnostics/logging). Pure function.
 */
export function findUsedCodeAcrossAll(
    currentUses: UsesMap | null,
    cachedUses: CachedInvitesMap | null,
): UsedCodeResult | null {
    if (!currentUses || !cachedUses) return null;
    const candidates: string[] = [];
    for (const [code, uses] of currentUses) {
        const cached = cachedUses.get(code);
        if (cached !== undefined && uses > cached.uses) {
            candidates.push(code);
        }
    }
    if (candidates.length >= 1) {
        // biome-ignore lint/style/noNonNullAssertion: length checked above
        return { code: candidates[0]!, ambiguous: candidates.length > 1, candidateCodes: candidates };
    }
    return null;
}

/** Inspect one tracked invite against current vs cached use counts. Pure function. */
export function checkSingleInvite(
    userInvite: UserInviteRow,
    currentUses: UsesMap | null,
    cachedUses: CachedInvitesMap | null,
    logPrefix: string,
): SingleInviteCheck {
    const current = currentUses?.get(userInvite.inviteCode);
    const cached = cachedUses?.get(userInvite.inviteCode);

    if (current === undefined) {
        logWarn(
            `${logPrefix} Tracked invite ${userInvite.inviteCode} (inviter ${userInvite.userId}) not on Discord — marking stale.`,
        );
        return {
            isStale: true,
            usageIncreased: false,
            delta: 0,
            inviterId: userInvite.userId,
            inviteCode: userInvite.inviteCode,
        };
    }

    let delta = 0;
    let usageIncreased = false;
    if (cachedUses && cached !== undefined) {
        if (current > cached.uses) {
            delta = current - cached.uses;
            usageIncreased = true;
            logDebug(`${logPrefix} ${userInvite.inviteCode} uses: ${cached.uses} → ${current} (Δ${delta}).`);
        }
    } else {
        // Cache miss: `current` is the lifetime use count, not a diff. Attributing
        // on it would credit this invite for joins that happened long ago.
        logDebug(
            `${logPrefix} Cache miss for ${userInvite.inviteCode} (uses=${current}); no baseline to diff against.`,
        );
    }

    return {
        isStale: false,
        usageIncreased,
        delta,
        inviterId: userInvite.userId,
        inviteCode: userInvite.inviteCode,
    };
}

/**
 * Compare every tracked user-invite against current Discord state and decide attribution.
 *
 * Returns:
 * - `attribution`: the inviter + invite-code we believe was used, or null if undecidable.
 * - `staleInviteCodes`: codes that no longer exist on Discord — caller should purge from DB.
 * - `ambiguous`: true when multiple tracked invites incremented in the same window.
 *
 * With more than one candidate there is no safe guess, so `attribution` is null. The
 * caller may still fall back to native-invite creator resolution for the used code.
 */
export function findUsedInviteAndStale(
    currentUses: UsesMap | null,
    cachedUses: CachedInvitesMap | null,
    trackedUserInvites: readonly UserInviteRow[],
    logPrefix: string,
): AttributionResult {
    if (!currentUses) {
        logWarn(`${logPrefix} Cannot attribute: currentUses is null (perms or API error).`);
        return { attribution: null, staleInviteCodes: [], ambiguous: false };
    }
    if (!cachedUses) {
        logWarn(`${logPrefix} Cannot attribute: cachedUses is null (cache failed).`);
        return { attribution: null, staleInviteCodes: [], ambiguous: false };
    }

    const stale: string[] = [];
    const candidates: Attribution[] = [];

    for (const ui of trackedUserInvites) {
        const r = checkSingleInvite(ui, currentUses, cachedUses, logPrefix);
        if (r.isStale) {
            stale.push(r.inviteCode);
        } else if (r.usageIncreased) {
            candidates.push({ inviterId: r.inviterId, inviteCode: r.inviteCode, delta: r.delta });
        }
    }

    if (candidates.length === 1) {
        // biome-ignore lint/style/noNonNullAssertion: length === 1 guarantees [0] exists
        const a = candidates[0]!;
        if (a.delta > 1) {
            // A counter can jump by more than one if several joins landed before this snapshot.
            // Per-guild serialization keeps that window small, but it is still a shared counter.
            logWarn(`${logPrefix} ${a.inviteCode} jumped Δ${a.delta} for one join — may include concurrent joins.`);
        }
        logInfo(`${logPrefix} Attributed to ${a.inviterId} via ${a.inviteCode} (Δ${a.delta}).`);
        return { attribution: a, staleInviteCodes: stale, ambiguous: false };
    }
    if (candidates.length > 1) {
        const detail = candidates.map((c) => `${c.inviteCode}(+${c.delta})`).join(', ');
        logWarn(`${logPrefix} Ambiguous attribution [${detail}] — no inviter credit.`);
        return { attribution: null, staleInviteCodes: stale, ambiguous: true };
    }
    logInfo(`${logPrefix} No tracked invite usage increased.`);
    return { attribution: null, staleInviteCodes: stale, ambiguous: false };
}

/**
 * Resolve a native-invite creator for an unambiguous used code.
 *
 * Fallback chain: live `Invite.inviter.id` → live `Invite.inviterId` → cached creator →
 * none. Bot-created invites and self-invites are never credited (bot invites are owned
 * by the tracked-invite path; a bot can't invite itself into a guild).
 *
 * Returns null when the code is missing/ambiguous, no creator is known, or the creator
 * is excluded. Pure function.
 */
export function resolveNativeAttribution(
    usedCode: UsedCodeResult | null,
    currentInvites: ReadonlyMap<string, NativeInviteInfo> | null,
    getCachedInviterId: (code: string) => string | null | undefined,
    joinerId: string,
    botUserId?: string | null,
): NativeAttribution | null {
    if (!usedCode || usedCode.ambiguous) return null;
    const code = usedCode.code;
    const live = currentInvites?.get(code);
    const creator = live?.inviter?.id ?? live?.inviterId ?? getCachedInviterId(code) ?? null;
    if (!creator) return null;
    if (creator === joinerId) return null;
    if (botUserId && creator === botUserId) return null;
    return { inviterId: creator, inviteCode: code };
}
