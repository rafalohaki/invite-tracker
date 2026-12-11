import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { LeaderboardPeriod } from '@/types/db.ts';

export const LEADERBOARD_PAGE_SIZE = 10;
export const MAX_LEADERBOARD_PAGE = 10_000;

/**
 * Builds the Prev/Next row. State is encoded entirely in `customId` — no in-memory collector.
 * The owner id is embedded so only the user who ran `/leaderboard` can paginate the message.
 */
export function buildLeaderboardRow(
    page: number,
    hasMore: boolean,
    period: LeaderboardPeriod,
    ownerId: string,
): ActionRowBuilder<ButtonBuilder> {
    const prev = new ButtonBuilder()
        .setCustomId(`lb:prev:${page}:${period}:${ownerId}`)
        .setLabel('◀ Previous')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 0);
    const next = new ButtonBuilder()
        .setCustomId(`lb:next:${page}:${period}:${ownerId}`)
        .setLabel('Next ▶')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!hasMore);
    return new ActionRowBuilder<ButtonBuilder>().setComponents(prev, next);
}

export interface LeaderboardButtonState {
    dir: 'prev' | 'next';
    page: number;
    period: LeaderboardPeriod;
    /**
     * Discord user id of the message owner. `''` marks a public board (persistent
     * ranking-channel message) that anyone may paginate; `null` marks a legacy
     * 4-part id that predates owner binding and is likewise treated as public.
     */
    ownerId: string | null;
}

/**
 * Parses a customId like `lb:next:3:week:123456789012345678`.
 * Public boards encode an empty owner (`lb:next:3:week:`); legacy 4-part ids
 * (`lb:next:3:week`) parse with `ownerId: null`.
 * Returns null if the format doesn't match.
 */
export function parseLeaderboardCustomId(customId: string): LeaderboardButtonState | null {
    const parts = customId.split(':');
    if (parts.length !== 4 && parts.length !== 5) return null;
    const [ns, dir, pageStr, period] = parts;
    const ownerId = parts.length === 5 ? (parts[4] ?? '') : null;
    if (ns !== 'lb') return null;
    if (dir !== 'prev' && dir !== 'next') return null;
    if (period !== 'all' && period !== 'week' && period !== 'month') return null;
    const rawPage = Number(pageStr);
    if (!Number.isInteger(rawPage)) return null;
    const page = Math.min(MAX_LEADERBOARD_PAGE, Math.max(0, rawPage));
    return { dir, page, period, ownerId };
}
