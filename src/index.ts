import { createClient } from '@/client.ts';
import { buildCommands } from '@/commands/index.ts';
import { loadSettingsIntoEnv } from '@/config/bootstrap.ts';
import { env } from '@/config/env.ts';
import { createDb } from '@/db/client.ts';
import { createRepositories } from '@/db/repositories/index.ts';
import { registerEvents } from '@/events/index.ts';
import { loadTranslations } from '@/i18n/translator.ts';
import type { AppContext } from '@/types/discord.ts';
import { configuredLogLevel, logError, logInfo } from '@/utils/logger.ts';

if (!process.env['DISCORD_TOKEN']) process.env['DISCORD_TOKEN'] = 'admin-panel-placeholder';
if (!process.env['CLIENT_ID']) process.env['CLIENT_ID'] = '000000000000000000';

const bootstrapDb = createDb(process.env['DATABASE_PATH'] ?? './invites.db');
loadSettingsIntoEnv(bootstrapDb);
bootstrapDb.close();

const hasDiscordCredentials = Boolean(
    process.env['DISCORD_TOKEN'] &&
        process.env['CLIENT_ID'] &&
        process.env['DISCORD_TOKEN'] !== 'admin-panel-placeholder' &&
        process.env['CLIENT_ID'] !== '000000000000000000',
);

const adminToken = process.env['ADMIN_TOKEN'];
const adminPortRaw = Number(process.env['ADMIN_PORT'] ?? process.env['SERVER_PORT'] ?? 3000);
const adminPort = Number.isInteger(adminPortRaw) && adminPortRaw > 0 && adminPortRaw <= 65535 ? adminPortRaw : 3000;
const adminHost = process.env['ADMIN_HOST'] ?? '127.0.0.1';
const adminDbPath = process.env['DATABASE_PATH'] ?? './invites.db';
const shouldStartAdmin = Boolean(adminToken);
const client = createClient();
let adminHandle: { stop(): void } | undefined;

if (shouldStartAdmin && adminToken) {
    try {
        const { startAdminServer } = await import('@/admin/server.ts');
        adminHandle = startAdminServer({
            port: adminPort,
            host: adminHost,
            dbPath: adminDbPath,
            token: adminToken,
            client,
        });
    } catch (err) {
        logError('[Config] Admin panel failed to start; continuing bot only:', err);
    }
}

if (!hasDiscordCredentials) {
    if (!adminHandle) {
        console.error('[Config] Missing DISCORD_TOKEN/CLIENT_ID and admin panel is disabled.');
        process.exit(1);
    }
    console.warn('[Config] Missing DISCORD_TOKEN/CLIENT_ID; admin panel is running for setup');
    await new Promise(() => {});
}

logInfo('Bot booting…');
logInfo(`[Config] Log Level: ${configuredLogLevel()}`);
logInfo(`[Config] Database: ${env.DATABASE_PATH}`);
logInfo(`[Config] Locale (global default): ${env.LOCALE_LANG}`);
logInfo(
    `[Config] Validation: every ${env.VALIDATION_CHECK_INTERVAL_MINUTES}min, period ${env.VALIDATION_PERIOD_DAYS}d`,
);
logInfo(`[Config] Anti-cheat window (default): ${env.ANTI_CHEAT_WINDOW_DAYS}d`);

loadTranslations();

const db = createDb(env.DATABASE_PATH);
const ctx: AppContext = { db, repos: createRepositories(db) };

for (const command of buildCommands(ctx)) {
    client.commands.set(command.data.name, command);
}
const eventHandles = registerEvents(client, ctx);

// Graceful shutdown.
let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo(`Received ${signal}. Shutting down gracefully…`);
    try {
        eventHandles.cancelValidation();
        logInfo('Validation scheduler stopped.');
        await eventHandles.stopEventScheduler();
        logInfo('Event scheduler stopped.');
        await eventHandles.stopRankingScheduler();
        logInfo('Ranking scheduler stopped.');
    } catch (err) {
        logError('Failed to stop validation scheduler:', err);
    }
    try {
        // destroy() returns Promise<void> (closes the gateway + REST agent) — await it
        // so the DB close below happens after Discord teardown completes.
        await client.destroy();
        logInfo('Discord client destroyed.');
    } catch (err) {
        logError('Failed to destroy client:', err);
    }
    try {
        adminHandle?.stop();
        if (adminHandle) logInfo('Admin panel stopped.');
    } catch (err) {
        logError('Failed to stop admin panel:', err);
    }
    try {
        db.close();
        logInfo('SQLite database closed.');
    } catch (err) {
        logError('Failed to close database:', err);
    }
    process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => logError('Unhandled promise rejection:', reason));
process.on('uncaughtException', (err) => {
    logError('Uncaught exception:', err);
    process.exit(1);
});

logInfo('Logging in to Discord…');
client.login(env.DISCORD_TOKEN).catch((err: unknown) => {
    logError('FATAL: Discord login failed:', err);
    process.exit(1);
});
