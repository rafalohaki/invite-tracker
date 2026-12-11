import { EVENT_SCHEDULER_INTERVAL_MS, INITIAL_EVENT_DELAY_MS } from '@/config/constants.ts';
import { announceEventEnded, announceEventStarted } from '@/services/event-announcer.ts';
import { applyEventAwards, prepareEventAwards, revokeMissedSeriesRoles } from '@/services/event-rewards.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logError, logInfo } from '@/utils/logger.ts';
import { nextMonthlyStartUtc } from '@/utils/time.ts';

export interface EventSchedulerHandle {
    stop(): Promise<void>;
}

export async function runEventSchedulerTick(client: AppClient, ctx: AppContext, now: Date = new Date()): Promise<void> {
    const nowIso = now.toISOString();
    const repo = ctx.repos.events;

    for (const event of repo.listEventsDueToStart(nowIso)) {
        const started = repo.startEvent(event.guildId, event.id, nowIso);
        if (!started) continue;
        logInfo(`[Events] Started ${started.id} (${started.name}) in ${started.guildId}`);
    }

    for (const event of repo.listEventsDueToEnd(nowIso)) {
        const ended = repo.endEvent(event.guildId, event.id, nowIso);
        if (!ended) continue;
        logInfo(`[Events] Ended ${ended.id} (${ended.name}) in ${ended.guildId}`);
    }

    for (const event of repo.listEndedEventsWithoutAwards()) {
        const graceDays = ctx.repos.guildConfig.getOrDefault(event.guildId).validation_period_days;
        if (Date.parse(event.endsAt) + graceDays * 86_400_000 > now.getTime()) continue;
        // The ranking only counts validated joins; a pending row inside the window may still
        // turn into a qualifier, so snapshotting awards now would truncate the results.
        const pending = ctx.repos.trackedJoins.countPendingInWindow(event.guildId, event.startsAt, event.endsAt);
        if (pending > 0) {
            logInfo(`[Events] Deferring awards for ${event.id}: ${pending} pending join(s) in window`);
            continue;
        }
        prepareEventAwards(repo, event.guildId, event.id);
    }

    for (const event of repo.listActiveEventsWithoutStartAnnouncement()) {
        const locale = ctx.repos.guildConfig.getLocale(event.guildId);
        const ok = await announceEventStarted(client, event, locale);
        if (ok) repo.markAnnouncedStart(event.guildId, event.id, nowIso);
    }

    for (const event of repo.listEndedEventsWithoutEndAnnouncement()) {
        const locale = ctx.repos.guildConfig.getLocale(event.guildId);
        const ok = await announceEventEnded(client, event, locale);
        if (ok) repo.markAnnouncedEnd(event.guildId, event.id, nowIso);
    }

    for (const event of repo.listEventsWithPendingAwards()) {
        await applyEventAwards(client, ctx, event.guildId, event.id);
    }

    for (const series of repo.listActiveMonthlySeries()) {
        const latest = repo.getLatestEventForSeries(series.id);
        if (!latest || latest.status !== 'ended') continue;
        await revokeMissedSeriesRoles(client, ctx, series.guildId, series.id, latest.id);
    }
    for (const series of repo.listActiveMonthlySeries()) {
        if (repo.listOpenSeriesEvents(series.id).length > 0) continue;
        const latest = repo.getLatestEventForSeries(series.id);
        // A cancelled cycle means an admin stopped this series; do not resurrect it.
        if (latest?.status === 'cancelled') continue;
        const startsAt = nextMonthlyStartUtc(
            series.dayOfMonth ?? 1,
            series.durationDays,
            now,
            latest?.startsAt ?? null,
        );
        const endsAt = new Date(Date.parse(startsAt) + series.durationDays * 24 * 60 * 60 * 1000).toISOString();
        try {
            repo.createEvent(series.guildId, {
                seriesId: series.id,
                name: series.name,
                type: series.type,
                startsAt,
                endsAt,
                threshold: series.threshold,
                topN: series.topN,
                rewardRoleId: series.rewardRoleId,
                rewardBonusInvites: series.rewardBonusInvites,
                announceChannelId: series.announceChannelId,
            });
            logInfo(`[Events] Scheduled next series event ${series.id} at ${startsAt}`);
        } catch (err) {
            logError(`[Events] Failed to schedule next series event ${series.id}:`, err);
        }
    }
}

export function startEventScheduler(client: AppClient, ctx: AppContext): EventSchedulerHandle {
    let stopped = false;
    let inFlight: Promise<void> | null = null;

    const tick = (): void => {
        if (stopped || inFlight) return;
        inFlight = runEventSchedulerTick(client, ctx)
            .catch((err) => logError('[Events] Scheduler tick failed:', err))
            .finally(() => {
                inFlight = null;
            });
    };

    const initial = setTimeout(tick, INITIAL_EVENT_DELAY_MS);
    const interval = setInterval(tick, EVENT_SCHEDULER_INTERVAL_MS);
    logInfo(`[Events] Scheduler armed: every ${EVENT_SCHEDULER_INTERVAL_MS / 60_000} min`);

    return {
        async stop(): Promise<void> {
            stopped = true;
            clearTimeout(initial);
            clearInterval(interval);
            await inFlight;
        },
    };
}
