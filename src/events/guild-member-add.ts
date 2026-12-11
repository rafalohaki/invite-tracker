import { Events, type Guild, type GuildMember } from 'discord.js';
import { INVITE_FETCH_DELAY_MS } from '@/config/constants.ts';
import { detectRejoin } from '@/services/anti-cheat.ts';
import { isAccountTooYoung } from '@/services/anti-fake.ts';
import { type JoinLogDetails, type JoinLogKind, renderJoinLogLine, sendEventLog } from '@/services/event-log.ts';
import {
    findUsedCodeAcrossAll,
    findUsedInviteAndStale,
    resolveNativeAttribution,
} from '@/services/invite-attribution.ts';
import { cacheGuildInvites, ensureCachedInvites, fetchInvitesSafe } from '@/services/invite-cache.ts';
import { applyLabelAutoRole } from '@/services/invite-labels.ts';
import { sendWelcomeMessage } from '@/services/welcome.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { ensureFullMemberData } from '@/utils/discord-members.ts';
import { logError, logInfo, logWarn } from '@/utils/logger.ts';
import { hasManageGuild } from '@/utils/permissions.ts';

export function registerGuildMemberAdd(client: AppClient, ctx: AppContext): void {
    /**
     * Per-guild serialization chain. Invite attribution is a fetch → diff → record →
     * refresh cycle against a global use counter, so two joins processed concurrently
     * would both diff against the same snapshot and steal each other's attribution.
     * Chaining per guild makes that cycle atomic; different guilds still run in parallel.
     * `settled` swallows failures so one bad join can never wedge the queue.
     */
    const guildQueues = new Map<string, Promise<unknown>>();

    const enqueue = <T>(guildId: string, task: () => Promise<T>): Promise<T> => {
        const previous = guildQueues.get(guildId) ?? Promise.resolve();
        const run = previous.then(task, task);
        const settled = run.then(
            () => undefined,
            () => undefined,
        );
        guildQueues.set(guildId, settled);
        void settled.then(() => {
            if (guildQueues.get(guildId) === settled) guildQueues.delete(guildId);
        });
        return run;
    };

    async function handleJoin(rawMember: GuildMember): Promise<void> {
        const base = `[GuildMemberAdd][Guild:${rawMember.guild?.id ?? 'N/A'}][User:${rawMember.id}]`;
        // Set once a live snapshot is consumed; the finally block refreshes the cache
        // even when a later step throws, so the next serialized join never diffs stale counts.
        let guildToRefresh: Guild | null = null;
        try {
            const member = await ensureFullMemberData(rawMember);
            if (!member) {
                logWarn(`${base} Unusable member data — skipping.`);
                return;
            }
            const { guild, user } = member;
            const prefix = `[GuildMemberAdd][Guild:${guild.id}][User:${user.id}]`;
            logInfo(`${prefix} User ${user.username} joined.`);

            // Best-effort join-log dispatch (no-op unless log_channel_id is configured).
            const postJoinLog = async (kind: JoinLogKind, details: Omit<JoinLogDetails, 'userId'> = {}) => {
                try {
                    const locale = ctx.repos.guildConfig.getLocale(guild.id);
                    await sendEventLog(ctx, guild, renderJoinLogLine(kind, { userId: user.id, ...details }, locale));
                } catch (err) {
                    logError(`${prefix} Join log dispatch failed:`, err);
                }
            };

            if (!hasManageGuild(guild)) {
                logWarn(`${prefix} Bot lacks Manage Guild — recording join without attribution.`);
                ctx.repos.joinHistory.record(guild.id, user.id, null, null);
                await postJoinLog('unattributed');
                return;
            }

            // 1. Heuristic delay so Discord's invite-uses counter has time to propagate.
            await Bun.sleep(INVITE_FETCH_DELAY_MS);

            const currentInvites = await fetchInvitesSafe(guild);
            const cachedInvites = await ensureCachedInvites(guild);
            guildToRefresh = guild;

            // 2. Build the {code → uses} map from the live invites collection.
            const currentUses = new Map<string, number>();
            if (currentInvites) {
                for (const inv of currentInvites.values()) {
                    currentUses.set(inv.code, inv.uses ?? 0);
                }
            }
            const liveUses = currentInvites ? currentUses : null;

            // 2b. Source tracking: detect the used code across ALL guild invites. Labels and
            // native credit apply to arbitrary codes, but only when the code is unambiguous.
            const usedCode = findUsedCodeAcrossAll(liveUses, cachedInvites);
            if (usedCode?.ambiguous) {
                logWarn(
                    `${prefix} Ambiguous invite source [${usedCode.candidateCodes.join(', ')}] — no label role or native credit.`,
                );
            }
            const unambiguousCode = usedCode && !usedCode.ambiguous ? usedCode.code : null;
            const labelRow = unambiguousCode ? ctx.repos.inviteLabels.get(guild.id, unambiguousCode) : null;
            if (labelRow) {
                logInfo(`${prefix} Join source label: '${labelRow.label}' (code ${unambiguousCode}).`);
            }
            const sourceLabel = labelRow?.label ?? null;

            // 3. Compare against tracked bot-generated invites. With multiple candidates the
            // tracked path attributes nothing; the native fallback below may still resolve.
            const trackedInvites = ctx.repos.userInvites.getAllInGuild(guild.id);
            const { attribution: trackedAttribution, staleInviteCodes } = findUsedInviteAndStale(
                liveUses,
                cachedInvites,
                trackedInvites,
                prefix,
            );
            // The tracked diff and the across-all diff must agree on the used code.
            // When several codes moved (ambiguous) or none matched, the tracked
            // candidate may belong to a concurrent join — never credit it here.
            const attribution =
                trackedAttribution && trackedAttribution.inviteCode === unambiguousCode ? trackedAttribution : null;
            if (trackedAttribution && !attribution) {
                logWarn(
                    `${prefix} Tracked attribution via ${trackedAttribution.inviteCode} discarded: across-all used code is ${unambiguousCode ?? 'ambiguous/unknown'}.`,
                );
            }

            // 4. Purge stale invites (deleted on Discord but still in our DB).
            if (staleInviteCodes.length > 0) {
                logInfo(`${prefix} Cleaning up ${staleInviteCodes.length} stale invite(s).`);
                try {
                    ctx.repos.userInvites.deleteManyByCode(staleInviteCodes, guild.id);
                } catch (err) {
                    logError(`${prefix} Stale cleanup failed:`, err);
                }
            }

            // 5. Native fallback: credit the creator of any unambiguous invite that isn't
            // bot-generated (tracked path owns those). Creator comes from the live invite,
            // then the cached snapshot; vanity/system invites have no creator and stay
            // unattributed.
            const nativeAttribution = attribution
                ? null
                : resolveNativeAttribution(
                      usedCode,
                      currentInvites,
                      (code) => cachedInvites?.get(code)?.inviterId,
                      user.id,
                      client.user?.id ?? null,
                  );
            if (nativeAttribution) {
                logInfo(
                    `${prefix} Native invite attribution: code ${nativeAttribution.inviteCode} created by ${nativeAttribution.inviterId}.`,
                );
            }
            const credit = attribution ?? nativeAttribution;

            // 6. Decide anti-fake / anti-cheat BEFORE any label role so flagged joins get no
            // perks on every branch (tracked, native, or unattributed).
            const cfg = ctx.repos.guildConfig.getOrDefault(guild.id);
            const isFake = isAccountTooYoung(user.createdTimestamp, cfg.min_account_age_days);
            const verdict = credit
                ? detectRejoin(ctx, guild.id, user.id, credit.inviterId, cfg.anti_cheat_window_days)
                : null;
            const rejoinSuspicious = verdict?.isSuspicious === true;

            // 7. Always record JoinHistory (with or without inviter attribution). The
            // unambiguous used code fills inviteCodeUsed even without credit so label stats
            // cover every detectable join. Capture id for potential flagging.
            const joinHistoryId = ctx.repos.joinHistory.record(
                guild.id,
                user.id,
                credit?.inviterId ?? null,
                credit?.inviteCode ?? unambiguousCode,
            );

            // 8. Auto-role for labeled invites — independent of inviter credit, withheld from
            // fake accounts and suspicious rejoins. An unattributed join has no inviter to
            // compare against, so only the fake check applies there.
            if (labelRow && !isFake && !rejoinSuspicious) {
                await applyLabelAutoRole(ctx, guild, member, labelRow);
            }

            // 9. With credit, run the full tracked-join flow. Flagged joins skip pending
            // status, welcome and the attributed log line.
            if (credit) {
                if (isFake) {
                    logWarn(
                        `${prefix} Anti-fake flag: account created ${user.createdAt?.toISOString() ?? '?'} is younger than ${cfg.min_account_age_days}d — no invite credit.`,
                    );
                    ctx.repos.trackedJoins.upsertWithStatus(
                        guild.id,
                        user.id,
                        credit.inviterId,
                        credit.inviteCode,
                        'flagged',
                    );
                    await postJoinLog('flagged_fake', { inviterId: credit.inviterId, sourceLabel });
                } else if (rejoinSuspicious) {
                    logWarn(
                        `${prefix} Anti-cheat flag: ${user.id} previously invited by ${verdict?.previousInviterId ?? '?'}, now by ${credit.inviterId} within ${cfg.anti_cheat_window_days}d.`,
                    );
                    ctx.repos.trackedJoins.upsertWithStatus(
                        guild.id,
                        user.id,
                        credit.inviterId,
                        credit.inviteCode,
                        'flagged',
                    );
                    ctx.repos.joinHistory.flagAsRejoin(joinHistoryId);
                    await postJoinLog('flagged_rejoin', { inviterId: credit.inviterId, sourceLabel });
                } else {
                    ctx.repos.trackedJoins.upsertPending(guild.id, user.id, credit.inviterId, credit.inviteCode);
                    logInfo(
                        `${prefix} Recorded pending TrackedJoin (inviter ${credit.inviterId}, code ${credit.inviteCode}).`,
                    );

                    // Inviter's total credit (validated + bonus) — used by welcome {count} and the join log.
                    const validatedCount = ctx.repos.trackedJoins.countByStatus(
                        guild.id,
                        credit.inviterId,
                        'validated',
                    );
                    const bonusCount = ctx.repos.bonusInvites.get(guild.id, credit.inviterId);
                    const inviterTotal = validatedCount + bonusCount;

                    await postJoinLog('attributed', {
                        inviterId: credit.inviterId,
                        inviteCode: credit.inviteCode,
                        inviterTotal,
                        sourceLabel,
                    });

                    // Send welcome message (best effort — fetch inviter as a User, not a member of THIS guild,
                    // so we still mention them even if they since left).
                    try {
                        const inviterUser = await client.users.fetch(credit.inviterId).catch(() => null);
                        if (inviterUser) {
                            await sendWelcomeMessage(ctx, guild, member, inviterUser, inviterTotal);
                        }
                    } catch (err) {
                        logError(`${prefix} Welcome message dispatch failed:`, err);
                    }
                }
            } else {
                await postJoinLog('unattributed', { sourceLabel });
            }
        } catch (err) {
            logError(`${base} Uncaught error in handler:`, err);
        } finally {
            // Best effort: cacheGuildInvites swallows its own failures, and skipping this
            // would make the next queued join diff against the pre-join snapshot.
            if (guildToRefresh) await cacheGuildInvites(guildToRefresh);
        }
    }

    client.on(Events.GuildMemberAdd, (rawMember) => {
        const guildId = rawMember.guild?.id;
        if (!guildId) {
            logWarn(`[GuildMemberAdd][User:${rawMember.id}] Missing guild id — skipping.`);
            return;
        }
        return enqueue(guildId, () => handleJoin(rawMember));
    });
}
