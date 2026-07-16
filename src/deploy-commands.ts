/**
 * Atomically replaces the complete slash-command set in one Discord scope.
 *
 * CLI behavior:
 * - TEST_GUILD_ID set: sync the development guild;
 * - TEST_GUILD_ID unset: sync global commands.
 *
 * Development uses `src/dev.ts` and follows the same target selection.
 */
import { REST, Routes } from 'discord.js';
import { buildCommands } from '@/commands/index.ts';
import { env } from '@/config/env.ts';
import { createDb } from '@/db/client.ts';
import { createRepositories } from '@/db/repositories/index.ts';
import type { AppContext } from '@/types/discord.ts';
import { logError, logInfo } from '@/utils/logger.ts';

export type CommandDeploymentTarget = { kind: 'global' } | { kind: 'guild'; guildId: string };
type DiscordRoute = `/${string}`;

interface RestCommandWriter {
    put(route: DiscordRoute, options: { body: readonly unknown[] }): Promise<unknown>;
}

export interface DeployCommandsOptions {
    clientId: string;
    target: CommandDeploymentTarget;
    token?: string;
    rest?: RestCommandWriter;
}

export interface CommandDeploymentResult {
    count: number;
    names: string[];
    scope: string;
}

export function commandDeploymentTarget(testGuildId: string | undefined): CommandDeploymentTarget {
    return testGuildId ? { kind: 'guild', guildId: testGuildId } : { kind: 'global' };
}

export function commandRoute(clientId: string, target: CommandDeploymentTarget): DiscordRoute {
    return target.kind === 'guild'
        ? Routes.applicationGuildCommands(clientId, target.guildId)
        : Routes.applicationCommands(clientId);
}

export function commandScope(target: CommandDeploymentTarget): string {
    return target.kind === 'guild' ? `guild ${target.guildId}` : 'GLOBAL';
}

function createDiscordRest(token: string | undefined): REST {
    if (!token) {
        throw new Error('A Discord token is required to deploy commands.');
    }
    return new REST().setToken(token);
}

function resolveRest(options: DeployCommandsOptions): { rest: RestCommandWriter; ownedRest?: REST } {
    if (options.rest) {
        return { rest: options.rest };
    }

    const ownedRest = createDiscordRest(options.token);
    return { rest: ownedRest, ownedRest };
}

export async function deployCommands(options: DeployCommandsOptions): Promise<CommandDeploymentResult> {
    const { rest, ownedRest } = resolveRest(options);
    const db = createDb(':memory:');

    try {
        const ctx: AppContext = { db, repos: createRepositories(db) };
        const commands = buildCommands(ctx);
        const payload = commands.map((command) => command.data.toJSON());
        const names = commands.map((command) => command.data.name);
        const scope = commandScope(options.target);

        logInfo(`[Deploy] Replacing ${payload.length} command(s) in ${scope}: ${names.join(', ')}`);
        const result = await rest.put(commandRoute(options.clientId, options.target), { body: payload });
        const count = Array.isArray(result) ? result.length : payload.length;
        logInfo(`[Deploy] Discord acknowledged ${count} command(s) in ${scope}.`);
        return { count, names, scope };
    } finally {
        db.close();
        ownedRest?.clearHashSweeper();
        ownedRest?.clearHandlerSweeper();
    }
}

async function main(): Promise<void> {
    try {
        await deployCommands({
            clientId: env.CLIENT_ID,
            target: commandDeploymentTarget(env.TEST_GUILD_ID),
            token: env.DISCORD_TOKEN,
        });
    } catch (err) {
        logError('[Deploy] Failed to deploy commands:', err);
        process.exitCode = 1;
    }
}

if (import.meta.main) {
    await main();
}
