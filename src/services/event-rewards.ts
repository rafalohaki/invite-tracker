import { ROLE_ASSIGN_THROTTLE_MS } from '@/config/constants.ts';
import type { EventRepository } from '@/db/repositories/events.ts';
import { getEventRanking } from '@/services/event-ranking.ts';
import { assignEligibleRoles } from '@/services/role-rewards.ts';
import type { EventAwardRow, EventRow } from '@/types/db.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logInfo, logWarn } from '@/utils/logger.ts';
import { canAssignRole } from '@/utils/permissions.ts';

export interface EventRewardOptions {
    throttleMs?: number;
}

export interface EventRewardResult {
    grantedRole: number;
    grantedBonus: number;
    failed: number;
    pending: number;
    retried: number;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A bonus grant changes the inviter's total (validated + bonus), which can cross a
 * RoleRewards threshold. Re-run the role sweep after the grant; never let a Discord
 * fetch/role failure fail the award itself.
 */
async function syncRoleRewardsAfterBonus(
    client: AppClient,
    ctx: AppContext,
    guildId: string,
    userId: string,
): Promise<void> {
    try {
        const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
        if (!guild) return;
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) return;
        const validated = ctx.repos.trackedJoins.countByStatus(guildId, userId, 'validated');
        const bonus = ctx.repos.bonusInvites.get(guildId, userId);
        await assignEligibleRoles(ctx, guild, member, validated + bonus);
    } catch (err) {
        logWarn(`[Events][Guild:${guildId}][User:${userId}] Role reward sync after bonus failed:`, err);
    }
}

export function prepareEventAwards(repo: EventRepository, guildId: string, eventId: string): number {
    const event = repo.getEvent(guildId, eventId);
    if (!event || event.status !== 'ended') return 0;
    const ranking = getEventRanking(repo, guildId, eventId);
    if (!ranking) return 0;

    let created = 0;
    const roleId = event.rewardRoleId;
    const bonus = event.rewardBonusInvites;
    for (const qualifier of ranking.qualifiers) {
        if (roleId) {
            const before = repo.getAward(guildId, eventId, qualifier.userId, 'role');
            repo.ensureAward(guildId, eventId, qualifier.userId, 'role', roleId, null);
            if (!before) created++;
        }
        if (bonus > 0) {
            const before = repo.getAward(guildId, eventId, qualifier.userId, 'bonus');
            repo.ensureAward(guildId, eventId, qualifier.userId, 'bonus', null, bonus);
            if (!before) created++;
        }
    }
    repo.markAwardsPrepared(guildId, eventId, new Date().toISOString());
    return created;
}

async function grantRoleAward(
    client: AppClient,
    repo: EventRepository,
    event: EventRow,
    award: EventAwardRow,
    throttleMs: number,
): Promise<'granted' | 'failed' | 'skipped'> {
    if (award.status === 'granted' || award.status === 'revoked') return 'skipped';
    const guild =
        client.guilds.cache.get(event.guildId) ?? (await client.guilds.fetch(event.guildId).catch(() => null));
    if (!guild) {
        repo.markAwardFailed(event.guildId, award.id, 'guild-not-found');
        return 'failed';
    }
    const role = await guild.roles.fetch(award.roleId!).catch(() => null);
    if (!role) {
        repo.markAwardFailed(event.guildId, award.id, 'role-not-found');
        return 'failed';
    }
    const check = canAssignRole(guild, role);
    if (!check.ok) {
        repo.markAwardFailed(event.guildId, award.id, check.reason);
        return 'failed';
    }
    const member = await guild.members.fetch(award.userId).catch(() => null);
    if (!member) {
        repo.markAwardFailed(event.guildId, award.id, 'member-not-found');
        return 'failed';
    }
    if (member.roles.cache.has(award.roleId!)) {
        repo.markRoleAwardGranted(event.guildId, award.id);
        return 'granted';
    }
    try {
        await member.roles.add(award.roleId!, `Event reward: ${event.name}`);
        repo.markRoleAwardGranted(event.guildId, award.id);
        await sleep(throttleMs);
        return 'granted';
    } catch (err) {
        const reason = err instanceof Error ? err.message : 'role-add-failed';
        repo.markAwardFailed(event.guildId, award.id, reason);
        return 'failed';
    }
}

export async function applyEventAwards(
    client: AppClient,
    ctx: AppContext,
    guildId: string,
    eventId: string,
    options: EventRewardOptions = {},
): Promise<EventRewardResult> {
    const throttleMs = options.throttleMs ?? ROLE_ASSIGN_THROTTLE_MS;
    const event = ctx.repos.events.getEvent(guildId, eventId);
    const result: EventRewardResult = { grantedRole: 0, grantedBonus: 0, failed: 0, pending: 0, retried: 0 };
    if (!event) return result;

    for (const award of ctx.repos.events.listAwards(guildId, eventId)) {
        if (award.awardType === 'bonus') {
            if (award.status === 'pending' || award.status === 'failed') {
                const granted = ctx.repos.events.grantBonusAward(guildId, award.id);
                if (granted) {
                    result.grantedBonus++;
                    await syncRoleRewardsAfterBonus(client, ctx, guildId, granted.userId);
                }
            }
            continue;
        }
        if (award.status === 'failed') result.retried++;
        const outcome = await grantRoleAward(client, ctx.repos.events, event, award, throttleMs);
        if (outcome === 'granted') result.grantedRole++;
        else if (outcome === 'failed') result.failed++;
        else if (award.status === 'pending') result.pending++;
    }
    logInfo(
        `[Events] Rewards ${eventId}: +${result.grantedRole} roles, +${result.grantedBonus} bonus, ${result.failed} failed`,
    );
    return result;
}

export async function revokeMissedSeriesRoles(
    client: AppClient,
    ctx: AppContext,
    guildId: string,
    seriesId: string,
    latestEventId: string,
    options: EventRewardOptions = {},
): Promise<number> {
    const throttleMs = options.throttleMs ?? ROLE_ASSIGN_THROTTLE_MS;
    const series = ctx.repos.events.getSeries(guildId, seriesId);
    if (!series?.rewardRoleId) return 0;
    const ranking = getEventRanking(ctx.repos.events, guildId, latestEventId);
    if (!ranking) return 0;
    const qualified = new Set(ranking.qualifiers.map((entry) => entry.userId));
    const previous = ctx.repos.events.listGrantedRoleAwardsForSeries(seriesId, latestEventId);
    const byUser = new Map<string, EventAwardRow[]>();
    for (const award of previous) {
        if (award.roleId !== series.rewardRoleId) continue;
        const list = byUser.get(award.userId) ?? [];
        list.push(award);
        byUser.set(award.userId, list);
    }

    let revoked = 0;
    for (const [userId, awards] of byUser) {
        if (qualified.has(userId)) continue;
        const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
        if (!guild) continue;
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) {
            for (const award of awards) ctx.repos.events.markAwardRevoked(guildId, award.id, 'member-not-found');
            revoked += awards.length;
            continue;
        }
        if (!member.roles.cache.has(series.rewardRoleId)) {
            for (const award of awards) ctx.repos.events.markAwardRevoked(guildId, award.id, 'role-already-absent');
            revoked += awards.length;
            continue;
        }
        try {
            await member.roles.remove(series.rewardRoleId, `Event series missed: ${series.name}`);
            ctx.repos.events.revokeRoleAwardsForUserInSeries(
                seriesId,
                userId,
                series.rewardRoleId,
                'missed-cycle',
                latestEventId,
            );
            revoked += awards.length;
            await sleep(throttleMs);
        } catch (err) {
            const reason = err instanceof Error ? err.message : 'role-remove-failed';
            for (const award of awards) ctx.repos.events.markAwardRevokeFailed(guildId, award.id, reason);
            logWarn(`[Events] Revoke failed for ${userId} in ${seriesId}: ${reason}`);
        }
    }
    return revoked;
}
