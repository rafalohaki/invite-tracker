import { Events } from 'discord.js';
import { renderLeaveLogLine, sendEventLog } from '@/services/event-log.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logError, logInfo } from '@/utils/logger.ts';

export function registerGuildMemberRemove(client: AppClient, ctx: AppContext): void {
    client.on(Events.GuildMemberRemove, async (rawMember) => {
        const base = `[GuildMemberRemove][Guild:${rawMember.guild?.id ?? 'N/A'}][User:${rawMember.id}]`;
        try {
            // GuildMemberRemove already carries the stable guild and user IDs even for
            // partial members. Fetching a member after they left only adds a guaranteed
            // UNKNOWN_MEMBER request on cache misses.
            const guild = rawMember.guild;
            const guildId = guild.id;
            const userId = rawMember.id;

            const prefix = `[GuildMemberRemove][Guild:${guildId}][User:${userId}]`;
            logInfo(`${prefix} User left or was removed.`);

            const trackedChanges = ctx.repos.trackedJoins.markLeftEarly(guildId, userId);
            const historyChanges = ctx.repos.joinHistory.markLeft(guildId, userId);
            logInfo(
                `${prefix} Updates: TrackedJoins(pending→left_early)=${trackedChanges}, JoinHistory.markLeft=${historyChanges}.`,
            );

            try {
                const inviterId = ctx.repos.trackedJoins.getByInvitee(guildId, userId)?.inviterId ?? null;
                const locale = ctx.repos.guildConfig.getLocale(guildId);
                await sendEventLog(ctx, guild, renderLeaveLogLine(userId, inviterId, locale));
            } catch (err) {
                logError(`${prefix} Leave log dispatch failed:`, err);
            }
        } catch (err) {
            logError(`${base} Uncaught error in handler:`, err);
        }
    });
}
