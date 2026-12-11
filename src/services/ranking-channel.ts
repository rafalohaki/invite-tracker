import { MessageFlags } from 'discord.js';
import { renderLeaderboardPage } from '@/commands/leaderboard.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logInfo, logWarn } from '@/utils/logger.ts';

const RANKING_UPDATE_INTERVAL_MS = 10 * 60 * 1000;
const INITIAL_RANKING_DELAY_MS = 30 * 1000;

export interface RankingSchedulerHandle {
    stop(): Promise<void>;
}

export async function updateGuildRanking(
    client: AppClient,
    ctx: AppContext,
    guildId: string,
    channelId: string,
    messageId: string | null,
): Promise<boolean> {
    const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return false;
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased() || !('send' in channel)) {
        logWarn(`[Ranking] Channel ${channelId} for guild ${guildId} is missing or not text-based`);
        return false;
    }

    let components: Awaited<ReturnType<typeof renderLeaderboardPage>>['components'];
    try {
        // Public board: ownerId '' so anyone in the channel can paginate.
        ({ components } = await renderLeaderboardPage(ctx, guild, 0, 'all', ''));
    } catch (err) {
        logWarn(`[Ranking] Failed to render leaderboard for ${guildId}:`, err);
        return false;
    }
    const payload = {
        components,
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
    } as const;

    if (messageId) {
        const message = await channel.messages.fetch(messageId).catch(() => null);
        if (message) {
            try {
                await message.edit(payload);
                return true;
            } catch (err) {
                logWarn(`[Ranking] Failed to edit message ${messageId} in ${guildId}:`, err);
                return false;
            }
        }
    }

    try {
        const sent = await channel.send(payload);
        ctx.repos.guildConfig.set(guildId, 'ranking_channel_id', channelId);
        ctx.repos.guildConfig.setRankingMessageId(guildId, sent.id);
        logInfo(`[Ranking] Created ranking message ${sent.id} in ${guildId}`);
        return true;
    } catch (err) {
        logWarn(`[Ranking] Failed to send ranking message in ${guildId}:`, err);
        return false;
    }
}

export async function updateAllRankingChannels(client: AppClient, ctx: AppContext): Promise<void> {
    for (const target of ctx.repos.guildConfig.listRankingTargets()) {
        await updateGuildRanking(client, ctx, target.guildId, target.ranking_channel_id, target.ranking_message_id);
    }
}

export function startRankingScheduler(client: AppClient, ctx: AppContext): RankingSchedulerHandle {
    let stopped = false;
    let inFlight: Promise<void> | null = null;

    const tick = (): void => {
        if (stopped || inFlight) return;
        inFlight = updateAllRankingChannels(client, ctx)
            .catch((err) => logWarn('[Ranking] Scheduler tick failed:', err))
            .finally(() => {
                inFlight = null;
            });
    };

    const initial = setTimeout(tick, INITIAL_RANKING_DELAY_MS);
    const interval = setInterval(tick, RANKING_UPDATE_INTERVAL_MS);
    logInfo(`[Ranking] Scheduler armed: every ${RANKING_UPDATE_INTERVAL_MS / 60_000} min`);

    return {
        async stop(): Promise<void> {
            stopped = true;
            clearTimeout(initial);
            clearInterval(interval);
            await inFlight;
        },
    };
}
