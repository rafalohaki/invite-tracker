-- Add first-class Polish locale ('pl') to GuildConfig.
-- SQLite cannot alter a CHECK constraint in place; rebuild the table.
PRAGMA foreign_keys = OFF;

CREATE TABLE GuildConfig_new (
    guildId                TEXT PRIMARY KEY,
    validation_period_days INTEGER,
    welcome_channel_id     TEXT,
    welcome_template       TEXT,
    locale                 TEXT CHECK (locale IN ('en', 'pl', 'custom')),
    anti_cheat_window_days INTEGER,
    createdAt              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updatedAt              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    min_account_age_days   INTEGER,
    log_channel_id         TEXT
);

INSERT INTO GuildConfig_new (
    guildId,
    validation_period_days,
    welcome_channel_id,
    welcome_template,
    locale,
    anti_cheat_window_days,
    createdAt,
    updatedAt,
    min_account_age_days,
    log_channel_id
)
SELECT
    guildId,
    validation_period_days,
    welcome_channel_id,
    welcome_template,
    locale,
    anti_cheat_window_days,
    createdAt,
    updatedAt,
    min_account_age_days,
    log_channel_id
FROM GuildConfig;

DROP TABLE GuildConfig;
ALTER TABLE GuildConfig_new RENAME TO GuildConfig;

PRAGMA foreign_keys = ON;
