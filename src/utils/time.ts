/** Returns the current time as an ISO 8601 string (matches strftime('%Y-%m-%dT%H:%M:%fZ', 'now') in SQL). */
export function isoNow(): string {
    return new Date().toISOString();
}

/** Returns a timestamp `windowMs` in the past, ISO 8601. */
export function isoCutoff(windowMs: number): string {
    return new Date(Date.now() - windowMs).toISOString();
}

/**
 * Renders an ISO 8601 string as a Discord timestamp tag (`<t:unix:R>` → "3 days ago",
 * locale-aware on the client). Falls back to the raw string when unparsable.
 */
export function toDiscordTimestamp(iso: string, style: 'R' | 'f' | 'D' = 'R'): string {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return iso;
    return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/**
 * Next monthly event start in UTC. `dayOfMonth` is 1–28.
 * When `latestStartsAt` is provided, the next month after it is considered;
 * windows that already ended are skipped so the scheduler never backfills
 * multiple missed months.
 */
export function nextMonthlyStartUtc(
    dayOfMonth: number,
    durationDays: number,
    now: Date,
    latestStartsAt?: string | null,
): string {
    const durationMs = durationDays * 24 * 60 * 60 * 1000;
    const base = latestStartsAt ? new Date(latestStartsAt) : now;
    const year = base.getUTCFullYear();
    let month = base.getUTCMonth() + (latestStartsAt ? 1 : 0);
    const day = Math.min(Math.max(dayOfMonth, 1), 28);
    let candidate = Date.UTC(year, month, day, 0, 0, 0, 0);
    while (candidate + durationMs <= now.getTime()) {
        month++;
        candidate = Date.UTC(year, month, day, 0, 0, 0, 0);
    }
    return new Date(candidate).toISOString();
}
