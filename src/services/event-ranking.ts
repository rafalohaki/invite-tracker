import type { EventRepository } from '@/db/repositories/events.ts';
import type { EventRow } from '@/types/db.ts';

export interface EventRankingEntry {
    rank: number;
    userId: string;
    score: number;
}

export interface EventRankingResult {
    event: EventRow;
    entries: EventRankingEntry[];
    qualifiers: EventRankingEntry[];
}

export function getEventRanking(
    repo: EventRepository,
    guildId: string,
    eventId: string,
): EventRankingResult | null {
    const event = repo.getEvent(guildId, eventId);
    if (!event) return null;

    const rows = repo.getLeaderboard(guildId, eventId);
    const entries: EventRankingEntry[] = rows.map((row, index) => ({
        rank: index + 1,
        userId: row.userId,
        score: row.score,
    }));

    const qualifiers = entries.filter((entry) => {
        const passesThreshold = event.threshold === null || entry.score >= event.threshold;
        const passesTopN = event.topN === null || entry.rank <= event.topN;
        return passesThreshold && passesTopN;
    });

    return { event, entries, qualifiers };
}
