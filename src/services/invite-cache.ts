import type { Collection, Guild, Invite } from 'discord.js';
import { isMissingPermissions } from '@/utils/discord-errors.ts';
import { logDebug, logError, logWarn } from '@/utils/logger.ts';
import { hasManageGuild } from '@/utils/permissions.ts';

/**
 * A single invite as observed by the cache. `inviterId` is the invite's creator
 * (Discord's `Invite.inviter` / `inviterId`) — null for vanity and system invites,
 * which have no user creator. It lets join handling credit a join to the creator
 * of any native invite, not just bot-generated ones.
 */
export interface CachedInvite {
    uses: number;
    inviterId: string | null;
}

/**
 * Per-process in-memory snapshot: guildId → (inviteCode → {uses, inviterId}).
 * Rebuilt on bot startup and refreshed after every GuildMemberAdd / cache-miss event.
 *
 * Module-level state is intentional: the cache is global per-bot, and re-initializing it
 * mid-run is undesirable. Tests don't rely on live Discord state — they feed fake guilds
 * into `cacheGuildInvites` and clear per-guild entries between cases.
 */
const inviteCache: Map<string, Map<string, CachedInvite>> = new Map();

export async function cacheGuildInvites(guild: Guild): Promise<boolean> {
    const prefix = `[InviteCache][Guild:${guild.id}]`;
    if (!hasManageGuild(guild)) {
        logWarn(`${prefix} Missing 'Manage Guild' permission. Cannot cache invites.`);
        inviteCache.delete(guild.id);
        return false;
    }
    try {
        const invites = await guild.invites.fetch();
        const cached = new Map<string, CachedInvite>();
        for (const inv of invites.values()) {
            cached.set(inv.code, {
                uses: inv.uses ?? 0,
                inviterId: inv.inviter?.id ?? inv.inviterId ?? null,
            });
        }
        inviteCache.set(guild.id, cached);
        logDebug(`${prefix} Cached ${cached.size} invite uses.`);
        return true;
    } catch (err) {
        if (isMissingPermissions(err)) {
            logWarn(`${prefix} Lost Manage Guild permission mid-fetch.`);
        } else {
            logError(`${prefix} Failed to fetch invites:`, err);
        }
        inviteCache.delete(guild.id);
        return false;
    }
}

/** Cached snapshot for a guild, or undefined when it was never populated / was cleared. */
export function getCachedInvites(guildId: string): ReadonlyMap<string, CachedInvite> | undefined {
    return inviteCache.get(guildId);
}

/**
 * Creator of one cached code: a user id, null when the invite has no creator
 * (vanity/system), or undefined when the guild/code isn't cached.
 */
export function getCachedInviterId(guildId: string, inviteCode: string): string | null | undefined {
    return inviteCache.get(guildId)?.get(inviteCode)?.inviterId;
}

/**
 * Records a single invite (uses + creator) without a full refetch — fed by the
 * InviteCreate gateway event. No-op when the guild has no cache yet (the next
 * full rebuild will pick the invite up anyway).
 */
export function setCachedInvite(guildId: string, inviteCode: string, uses: number, inviterId: string | null): void {
    inviteCache.get(guildId)?.set(inviteCode, { uses, inviterId });
}

/** Drops a single invite from the cache — fed by the InviteDelete gateway event. */
export function removeCachedInvite(guildId: string, inviteCode: string): void {
    inviteCache.get(guildId)?.delete(inviteCode);
}

/** Returns the cached map, building it on demand. Null on permanent failure. */
export async function ensureCachedInvites(guild: Guild): Promise<ReadonlyMap<string, CachedInvite> | null> {
    const prefix = `[InviteCache][Guild:${guild.id}]`;
    let cached = inviteCache.get(guild.id);
    if (cached) return cached;
    logWarn(`${prefix} Cache missing; rebuilding now…`);
    const ok = await cacheGuildInvites(guild);
    cached = inviteCache.get(guild.id);
    if (!ok || !cached) {
        logError(`${prefix} Failed to establish invite cache; cannot attribute reliably.`);
        return null;
    }
    return cached;
}

export function clearGuildCache(guildId: string): boolean {
    return inviteCache.delete(guildId);
}

/** Fetches current invites without modifying the cache. Returns null on perm/API failure. */
export async function fetchInvitesSafe(guild: Guild): Promise<Collection<string, Invite> | null> {
    const prefix = `[InviteFetch][Guild:${guild.id}]`;
    if (!hasManageGuild(guild)) {
        logWarn(`${prefix} Missing 'Manage Guild' permission.`);
        return null;
    }
    try {
        return await guild.invites.fetch();
    } catch (err) {
        if (isMissingPermissions(err)) {
            logWarn(`${prefix} Lost Manage Guild permission mid-fetch (unexpected).`);
        } else {
            logError(`${prefix} Failed to fetch invites:`, err);
        }
        return null;
    }
}
