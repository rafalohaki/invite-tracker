import type { Database } from 'bun:sqlite';
import { ENV_ONLY_SETTING_KEYS, KNOWN_SETTING_KEYS } from './settings.ts';

/**
 * AppSettings are the operator-facing source of truth for bot keys.
 * Environment-only bootstrap keys are ignored here to avoid split-brain
 * (DATABASE_PATH) and panel lockout (ADMIN_*).
 */
export function loadSettingsIntoEnv(db: Database): void {
    const rows = db.query<{ key: string; value: string }, []>('SELECT key, value FROM AppSettings').all();
    for (const row of rows) {
        if (ENV_ONLY_SETTING_KEYS.has(row.key) || !KNOWN_SETTING_KEYS.has(row.key)) continue;
        process.env[row.key] = row.value;
    }
}
