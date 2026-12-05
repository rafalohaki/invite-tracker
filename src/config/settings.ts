/** Settings that may be stored in AppSettings and injected into the bot process. */
export const KNOWN_SETTING_KEYS = new Set([
    'DISCORD_TOKEN',
    'CLIENT_ID',
    'TEST_GUILD_ID',
    'ADMIN_IDS',
    'LOG_LEVEL',
    'LOCALE_LANG',
    'VALIDATION_PERIOD_DAYS',
    'VALIDATION_CHECK_INTERVAL_MINUTES',
    'ANTI_CHEAT_WINDOW_DAYS',
    'MIN_ACCOUNT_AGE_DAYS',
    'PERFORM_GUILD_DELETE_CLEANUP',
]);

/** Bootstrap-only settings: never read from the database. */
export const ENV_ONLY_SETTING_KEYS = new Set([
    'DATABASE_PATH',
    'ADMIN_HOST',
    'ADMIN_PORT',
    'ADMIN_TOKEN',
    'ADMIN_DB_PATH',
    'ADMIN_PUBLIC_URL',
]);
