import { describe, expect, it } from 'bun:test';
import { isoCutoff, isoNow, nextMonthlyStartUtc } from '@/utils/time.ts';

describe('isoNow / isoCutoff', () => {
    it('isoNow is a valid ISO 8601 string', () => {
        const now = isoNow();
        expect(new Date(now).toISOString()).toBe(now);
    });

    it('isoCutoff is in the past by the given window', () => {
        const cutoff = isoCutoff(60_000);
        const diff = Date.now() - new Date(cutoff).getTime();
        expect(diff).toBeGreaterThanOrEqual(60_000);
        expect(diff).toBeLessThan(60_500); // allow a few hundred ms for test scheduling
    });

    it('isoCutoff with 0 returns now', () => {
        const cutoff = isoCutoff(0);
        const diff = Math.abs(Date.now() - new Date(cutoff).getTime());
        expect(diff).toBeLessThan(50);
    });
});

describe('nextMonthlyStartUtc', () => {
    it('uses the current month when the window has not ended', () => {
        const now = new Date('2026-12-15T12:00:00.000Z');
        expect(nextMonthlyStartUtc(1, 28, now)).toBe('2026-12-01T00:00:00.000Z');
    });

    it('skips to the next month when the current window ended', () => {
        const now = new Date('2026-12-30T12:00:00.000Z');
        expect(nextMonthlyStartUtc(1, 7, now)).toBe('2027-01-01T00:00:00.000Z');
    });

    it('rolls over December and uses the next month after the latest start', () => {
        const now = new Date('2026-12-20T12:00:00.000Z');
        expect(nextMonthlyStartUtc(1, 7, now, '2026-12-01T00:00:00.000Z')).toBe('2027-01-01T00:00:00.000Z');
    });

    it('does not backfill multiple missed months', () => {
        const now = new Date('2027-04-15T12:00:00.000Z');
        expect(nextMonthlyStartUtc(1, 7, now, '2026-12-01T00:00:00.000Z')).toBe('2027-05-01T00:00:00.000Z');
    });
});
