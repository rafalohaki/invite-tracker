import { ActivityType, Events } from 'discord.js';
import { guildCommandPayload, registerGuildCommands } from '@/events/guild-create.ts';
import { t } from '@/i18n/translator.ts';
import { startEventScheduler } from '@/services/event-scheduler.ts';
import { cacheGuildInvites } from '@/services/invite-cache.ts';
import { startRankingScheduler } from '@/services/ranking-channel.ts';
import { startValidationScheduler } from '@/services/validation.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logError, logInfo } from '@/utils/logger.ts';

export interface ReadyHandles {
    cancelValidation: () => void;
    stopEventScheduler: () => Promise<void>;
    stopRankingScheduler: () => Promise<void>;
}

export function registerReady(client: AppClient, ctx: AppContext, handles: ReadyHandles): void {
    client.once(Events.ClientReady, async (readyClient) => {
        try {
            logInfo(`Logged in as ${readyClient.user.tag} (id ${readyClient.user.id})`);
            logInfo(`Operating in ${readyClient.guilds.cache.size} guild(s).`);

            try {
                const activityText = t('general.activity_text');
                readyClient.user.setActivity(activityText, { type: ActivityType.Listening });
            } catch (err) {
                logError('Failed to set activity:', err);
                readyClient.user.setActivity('Tracking invites', { type: ActivityType.Listening });
            }

            logInfo('[Ready] Initial invite caching…');
            let ok = 0;
            let failed = 0;
            for (const guild of readyClient.guilds.cache.values()) {
                if (await cacheGuildInvites(guild)) ok++;
                else failed++;
                await new Promise((r) => setTimeout(r, 300));
            }
            logInfo(`[Ready] Initial caching done: ${ok} ok, ${failed} failed/no-perm.`);

            // Reconcile guild-scoped commands for every guild present at ready.
            // Initial guilds never emit GuildCreate, and a guild joined while the
            // bot was offline (or a failed pre-boot deploy) would otherwise have
            // no commands until the next successful deploy. Bulk PUT is idempotent.
            logInfo('[Ready] Reconciling guild commands…');
            const payload = guildCommandPayload(ctx);
            let registered = 0;
            let regFailed = 0;
            for (const guild of readyClient.guilds.cache.values()) {
                if (await registerGuildCommands(client, payload, guild)) registered++;
                else regFailed++;
                await new Promise((r) => setTimeout(r, 300));
            }
            logInfo(`[Ready] Command reconciliation done: ${registered} ok, ${regFailed} failed.`);

            const scheduler = startValidationScheduler(client, ctx);
            handles.cancelValidation = () => scheduler.cancel();
            const eventScheduler = startEventScheduler(client, ctx);
            handles.stopEventScheduler = () => eventScheduler.stop();
            const rankingScheduler = startRankingScheduler(client, ctx);
            handles.stopRankingScheduler = () => rankingScheduler.stop();
        } catch (err) {
            logError('[Ready] Critical error during init:', err);
        }
    });
}
