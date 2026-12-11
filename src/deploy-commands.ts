/**
 * Registers (or updates) the bot's slash commands with Discord's REST API.
 * Run as: `bun src/deploy-commands.ts`
 *
 * If TEST_GUILD_ID is set, deploys to that guild (near-instant updates for dev).
 * Otherwise deploys to every guild the bot is in and clears global registrations:
 * all commands are guild-only (Guild context + GuildInstall), so global copies
 * would only duplicate the guild ones in clients. New guilds get their commands
 * from the GuildCreate handler at runtime.
 */
import { REST, Routes } from 'discord.js';
import { buildCommands } from '@/commands/index.ts';
import { loadSettingsIntoEnv } from '@/config/bootstrap.ts';
import { env } from '@/config/env.ts';
import { createDb } from '@/db/client.ts';
import { createRepositories } from '@/db/repositories/index.ts';
import type { AppContext } from '@/types/discord.ts';
import { logError, logInfo, logWarn } from '@/utils/logger.ts';

if (!process.env['DISCORD_TOKEN']) process.env['DISCORD_TOKEN'] = 'deploy-placeholder';
if (!process.env['CLIENT_ID']) process.env['CLIENT_ID'] = '000000000000000000';
const bootstrapDb = createDb(process.env['DATABASE_PATH'] ?? './invites.db');
loadSettingsIntoEnv(bootstrapDb);
bootstrapDb.close();
if (
    !process.env['DISCORD_TOKEN'] ||
    process.env['DISCORD_TOKEN'] === 'deploy-placeholder' ||
    !process.env['CLIENT_ID'] ||
    process.env['CLIENT_ID'] === '000000000000000000'
) {
    // Exit nonzero: nothing was deployed, so reporting success would mask
    // stale/duplicate registrations behind a green deploy.
    console.warn('[Deploy] Skipping slash-command deploy: DISCORD_TOKEN/CLIENT_ID not configured.');
    process.exit(1);
}

// We only need command metadata to deploy, not a live DB. But buildCommands(ctx) wants ctx,
// so we create a throwaway in-memory DB rather than touching the real one.
const db = createDb(':memory:');
const ctx: AppContext = { db, repos: createRepositories(db) };

const commands = buildCommands(ctx);
const payload = commands.map((c) => c.data.toJSON());
logInfo(`[Deploy] Built ${payload.length} command(s): ${commands.map((c) => c.data.name).join(', ')}`);

const rest = new REST().setToken(env.DISCORD_TOKEN);

async function main() {
    try {
        if (env.TEST_GUILD_ID) {
            logWarn(
                `[Deploy] TEST_GUILD_ID is set: deploying only to guild ${env.TEST_GUILD_ID}; other guilds and global registrations are left untouched.`,
            );
            const route = Routes.applicationGuildCommands(env.CLIENT_ID, env.TEST_GUILD_ID);
            logInfo(`[Deploy] Refreshing ${payload.length} commands (guild ${env.TEST_GUILD_ID})…`);
            const result = (await rest.put(route, { body: payload })) as unknown[];
            logInfo(`[Deploy] Discord acknowledged ${result.length} commands (guild ${env.TEST_GUILD_ID}).`);
            return;
        }

        // Guild-scoped copies update immediately and are the only registrations
        // (new guilds get theirs from the GuildCreate handler). Each guild is
        // attempted independently: one failure must not abort the remaining guilds.
        const guilds = (await rest.get(Routes.userGuilds())) as Array<{ id: string; name?: string }>;
        const failedScopes: string[] = [];
        for (const guild of guilds) {
            const route = Routes.applicationGuildCommands(env.CLIENT_ID, guild.id);
            try {
                const result = (await rest.put(route, { body: payload })) as unknown[];
                logInfo(`[Deploy] Guild ${guild.id} acknowledged ${result.length} commands.`);
            } catch (err) {
                failedScopes.push(guild.id);
                logError(`[Deploy] Guild ${guild.id} (${guild.name ?? 'unknown'}) failed to deploy:`, err);
            }
        }
        // Clear any global registrations: guild-scoped copies above are the only
        // ones clients should see (having both duplicates every command in-client).
        // Only when every guild succeeded — otherwise the global copies are the
        // fallback keeping commands usable in the failed guilds until re-deploy.
        if (failedScopes.length === 0) {
            logInfo('[Deploy] Clearing GLOBAL command registrations…');
            try {
                await rest.put(Routes.applicationCommands(env.CLIENT_ID), { body: [] });
                logInfo('[Deploy] GLOBAL commands cleared.');
            } catch (err) {
                failedScopes.push('GLOBAL');
                logError('[Deploy] Clearing global commands failed:', err);
            }
        } else {
            logWarn(
                '[Deploy] Skipping GLOBAL clear: some guild registrations failed (global copies remain as fallback).',
            );
        }
        if (failedScopes.length > 0) {
            logError(`[Deploy] ${failedScopes.length} scope(s) failed: ${failedScopes.join(', ')}`);
            process.exitCode = 1;
        }
    } catch (err) {
        logError('[Deploy] Failed to deploy commands:', err);
        process.exitCode = 1;
    } finally {
        db.close();
        // We never logged in, but discord.js REST keeps an internal agent alive.
        await new Promise<void>((resolve) => setImmediate(() => resolve()));
    }
}

await main();
