import { t } from '@/i18n/translator.ts';
import type { EventRow, Locale } from '@/types/db.ts';
import type { AppClient } from '@/types/discord.ts';
import { logWarn } from '@/utils/logger.ts';
import { toDiscordTimestamp } from '@/utils/time.ts';

async function sendAnnouncement(client: AppClient, event: EventRow, content: string): Promise<boolean> {
    if (!event.announceChannelId) return true;
    const channel = await client.channels.fetch(event.announceChannelId).catch(() => null);
    if (!channel || !channel.isTextBased() || !('send' in channel)) {
        logWarn(`[Events] Announcement channel ${event.announceChannelId} is not text-based or missing`);
        return false;
    }
    try {
        await channel.send({ content, allowedMentions: { parse: [] } });
        return true;
    } catch (err) {
        logWarn(`[Events] Failed to announce ${event.id}:`, err);
        return false;
    }
}

export async function announceEventStarted(client: AppClient, event: EventRow, locale: Locale): Promise<boolean> {
    return sendAnnouncement(
        client,
        event,
        t('events.started', { name: event.name, endsAt: toDiscordTimestamp(event.endsAt, 'f') }, locale),
    );
}

export async function announceEventEnded(client: AppClient, event: EventRow, locale: Locale): Promise<boolean> {
    return sendAnnouncement(client, event, t('events.ended', { name: event.name }, locale));
}
