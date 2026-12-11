import { Events, Routes } from 'discord.js';
import { buildCommands } from '@/commands/index.ts';
import { cacheGuildInvites } from '@/services/invite-cache.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logError, logInfo } from '@/utils/logger.ts';

/**
 * GuildCreate fires only for guilds joined while the bot is running (initial
 * guilds arrive via Ready instead, and deploy-commands covers those at boot).
 * Commands are guild-scoped only, so register the full set for the new guild
 * here — otherwise a freshly joined guild would have no slash commands until
 * the next restart. A registration failure is logged, never fatal: invite
 * caching must still run.
 */
export function registerGuildCreate(client: AppClient, ctx: AppContext): void {
    const payload = buildCommands(ctx).map((c) => c.data.toJSON());

    client.on(Events.GuildCreate, async (guild) => {
        try {
            logInfo(`Joined new guild: ${guild.name} (id ${guild.id}, ~${guild.memberCount} members).`);
            const appId = client.user?.id;
            if (appId) {
                try {
                    await client.rest.put(Routes.applicationGuildCommands(appId, guild.id), { body: payload });
                    logInfo(`[GuildCreate][Guild:${guild.id}] Registered ${payload.length} command(s).`);
                } catch (err) {
                    logError(`[GuildCreate][Guild:${guild.id}] Command registration failed:`, err);
                }
            }
            await cacheGuildInvites(guild);
        } catch (err) {
            logError(`[GuildCreate][Guild:${guild.id}] error during setup:`, err);
        }
    });
}
