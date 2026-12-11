import { Events, type Guild, Routes } from 'discord.js';
import { buildCommands } from '@/commands/index.ts';
import { cacheGuildInvites } from '@/services/invite-cache.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logError, logInfo, logWarn } from '@/utils/logger.ts';

const REGISTER_ATTEMPTS = 2;
const REGISTER_RETRY_DELAY_MS = 1000;

/**
 * Registers the full guild-scoped command payload for one guild (bulk
 * overwrite, idempotent). Retries once after a short delay so a transient
 * REST failure at join/boot does not leave the guild without commands.
 * Returns false instead of throwing — callers log and continue with the
 * rest of guild setup (invite caching) regardless.
 */
export type CommandPayload = ReturnType<ReturnType<typeof buildCommands>[number]['data']['toJSON']>;

export async function registerGuildCommands(
    client: AppClient,
    payload: CommandPayload[],
    guild: { id: string },
): Promise<boolean> {
    const appId = client.user?.id;
    if (!appId) {
        logWarn(`[GuildCommands][Guild:${guild.id}] Missing client user id — skipping command registration.`);
        return false;
    }
    for (let attempt = 1; attempt <= REGISTER_ATTEMPTS; attempt++) {
        try {
            await client.rest.put(Routes.applicationGuildCommands(appId, guild.id), { body: payload });
            logInfo(`[GuildCommands][Guild:${guild.id}] Registered ${payload.length} command(s).`);
            return true;
        } catch (err) {
            logError(`[GuildCommands][Guild:${guild.id}] Command registration failed (attempt ${attempt}):`, err);
            if (attempt < REGISTER_ATTEMPTS) await Bun.sleep(REGISTER_RETRY_DELAY_MS);
        }
    }
    return false;
}

export function guildCommandPayload(ctx: AppContext): CommandPayload[] {
    return buildCommands(ctx).map((c) => c.data.toJSON());
}

/**
 * Commands are guild-scoped only. Registration must cover every path a guild
 * can appear in:
 * - GuildCreate: joined while online (initial guilds never emit this)
 * - GuildAvailable: was unavailable at ready, became available later
 * Initial/unavailable guilds are reconciled at ClientReady in ready.ts.
 * Setup failures are logged, never fatal: invite caching must still run.
 */
export function registerGuildCreate(client: AppClient, ctx: AppContext): void {
    const payload = guildCommandPayload(ctx);

    const setupGuild = async (guild: Guild, label: string) => {
        try {
            await registerGuildCommands(client, payload, guild);
            await cacheGuildInvites(guild);
        } catch (err) {
            logError(`[${label}][Guild:${guild.id}] error during setup:`, err);
        }
    };

    client.on(Events.GuildCreate, async (guild) => {
        logInfo(`Joined new guild: ${guild.name} (id ${guild.id}, ~${guild.memberCount} members).`);
        await setupGuild(guild, 'GuildCreate');
    });

    client.on(Events.GuildAvailable, async (guild) => {
        logInfo(`Guild available: ${guild.name} (id ${guild.id}).`);
        await setupGuild(guild, 'GuildAvailable');
    });
}
