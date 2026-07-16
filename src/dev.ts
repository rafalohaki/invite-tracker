import { env } from '@/config/env.ts';
import { commandDeploymentTarget, commandScope, deployCommands } from '@/deploy-commands.ts';
import { getErrorMessage } from '@/utils/errors.ts';
import { logError, logInfo } from '@/utils/logger.ts';

try {
    const target = commandDeploymentTarget(env.TEST_GUILD_ID);
    if (process.argv.includes('--check')) {
        logInfo(`[Dev] Preflight passed for ${commandScope(target)} commands.`);
    } else {
        logInfo(`[Dev] Synchronizing ${commandScope(target)} commands before bot startup…`);
        await deployCommands({
            clientId: env.CLIENT_ID,
            target,
            token: env.DISCORD_TOKEN,
        });
        logInfo('[Dev] Command sync complete. Starting the bot…');
        const { startBot } = await import('@/index.ts');
        await startBot({ clearGuildCommandOverrides: target.kind === 'global' });
    }
} catch (err) {
    logError(`[Dev] Startup aborted: ${getErrorMessage(err)}`);
    process.exitCode = 1;
}
