import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { loadSettingsIntoEnv } from '@/config/bootstrap.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

describe('loadSettingsIntoEnv', () => {
    const original = { ...process.env };

    beforeEach(() => {
        process.env['LOG_LEVEL'] = 'ERROR';
    });

    afterEach(() => {
        process.env = { ...original };
    });

    test('overrides env for known bot settings', () => {
        const db = createTestDb();
        db.prepare('INSERT INTO AppSettings (key, value) VALUES (?, ?)').run('LOG_LEVEL', 'DEBUG');
        loadSettingsIntoEnv(db);
        expect(process.env['LOG_LEVEL']).toBe('DEBUG');
    });

    test('skips env-only and unknown keys', () => {
        const db = createTestDb();
        db.prepare('INSERT INTO AppSettings (key, value) VALUES (?, ?)').run('DATABASE_PATH', '/tmp/evil.db');
        db.prepare('INSERT INTO AppSettings (key, value) VALUES (?, ?)').run('UGLY_UNKNOWN', 'x');
        process.env['DATABASE_PATH'] = '/tmp/keep.db';
        loadSettingsIntoEnv(db);
        expect(process.env['DATABASE_PATH']).toBe('/tmp/keep.db');
        expect(process.env['UGLY_UNKNOWN']).toBeUndefined();
    });
});
