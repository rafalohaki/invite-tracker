-- EventSeries: recurring monthly template, per guild.
CREATE TABLE IF NOT EXISTS EventSeries (
    id                  TEXT    NOT NULL PRIMARY KEY,
    guildId             TEXT    NOT NULL,
    name                TEXT    NOT NULL,
    type                TEXT    NOT NULL CHECK (type IN ('contest', 'milestone', 'custom')),
    cadence             TEXT    NOT NULL DEFAULT 'none' CHECK (cadence IN ('monthly', 'none')),
    dayOfMonth          INTEGER CHECK (dayOfMonth IS NULL OR dayOfMonth BETWEEN 1 AND 28),
    durationDays        INTEGER NOT NULL CHECK (durationDays BETWEEN 1 AND 365),
    threshold           INTEGER CHECK (threshold IS NULL OR threshold >= 1),
    topN                INTEGER CHECK (topN IS NULL OR topN BETWEEN 1 AND 100),
    rewardRoleId        TEXT,
    rewardBonusInvites  INTEGER NOT NULL DEFAULT 0 CHECK (rewardBonusInvites BETWEEN 0 AND 10000),
    announceChannelId   TEXT,
    active              INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    createdAt           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updatedAt           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    CHECK (cadence = 'none' OR dayOfMonth IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_event_series_guild
    ON EventSeries(guildId, createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_event_series_monthly
    ON EventSeries(active, cadence);

-- One active monthly series per role prevents cross-series revoke conflicts.
CREATE UNIQUE INDEX IF NOT EXISTS uq_event_series_guild_role
    ON EventSeries(guildId, rewardRoleId)
    WHERE rewardRoleId IS NOT NULL AND active = 1;

-- Events: concrete occurrence. Historical rows survive series deletion.
CREATE TABLE IF NOT EXISTS Events (
    id                  TEXT    NOT NULL PRIMARY KEY,
    seriesId            TEXT    REFERENCES EventSeries(id) ON DELETE SET NULL,
    guildId             TEXT    NOT NULL,
    name                TEXT    NOT NULL,
    type                TEXT    NOT NULL CHECK (type IN ('contest', 'milestone', 'custom')),
    status              TEXT    NOT NULL DEFAULT 'scheduled'
                            CHECK (status IN ('scheduled', 'active', 'ended', 'cancelled')),
    startsAt            TEXT    NOT NULL,
    endsAt              TEXT    NOT NULL,
    threshold           INTEGER CHECK (threshold IS NULL OR threshold >= 1),
    topN                INTEGER CHECK (topN IS NULL OR topN BETWEEN 1 AND 100),
    rewardRoleId        TEXT,
    rewardBonusInvites  INTEGER NOT NULL DEFAULT 0 CHECK (rewardBonusInvites BETWEEN 0 AND 10000),
    announceChannelId   TEXT,
    awardsPreparedAt    TEXT,
    announcedStartAt    TEXT,
    announcedEndAt      TEXT,
    createdAt           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updatedAt           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    CHECK (endsAt > startsAt)
);

CREATE INDEX IF NOT EXISTS idx_events_guild_starts
    ON Events(guildId, startsAt DESC);
CREATE INDEX IF NOT EXISTS idx_events_guild_status_starts
    ON Events(guildId, status, startsAt DESC);
CREATE INDEX IF NOT EXISTS idx_events_series_starts
    ON Events(seriesId, startsAt DESC);
CREATE INDEX IF NOT EXISTS idx_events_due_start
    ON Events(startsAt) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS idx_events_due_end
    ON Events(endsAt) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_events_pending_awards
    ON Events(endsAt) WHERE status = 'ended' AND awardsPreparedAt IS NULL;

-- Prevent two live occurrences of one series at the same startsAt.
CREATE UNIQUE INDEX IF NOT EXISTS uq_events_series_start_live
    ON Events(seriesId, startsAt)
    WHERE seriesId IS NOT NULL AND status IN ('scheduled', 'active');

-- EventEntries: manual points for custom events.
CREATE TABLE IF NOT EXISTS EventEntries (
    eventId   TEXT    NOT NULL REFERENCES Events(id) ON DELETE CASCADE,
    userId    TEXT    NOT NULL,
    score     INTEGER NOT NULL CHECK (score BETWEEN -1000000 AND 1000000),
    note      TEXT,
    updatedAt TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (eventId, userId)
);

CREATE INDEX IF NOT EXISTS idx_event_entries_rank
    ON EventEntries(eventId, score DESC, userId ASC);

-- EventAwards: snapshot of what was due; status tracks execution.
CREATE TABLE IF NOT EXISTS EventAwards (
    id         TEXT NOT NULL PRIMARY KEY,
    eventId    TEXT NOT NULL REFERENCES Events(id) ON DELETE CASCADE,
    guildId    TEXT NOT NULL,
    userId     TEXT NOT NULL,
    awardType  TEXT NOT NULL CHECK (awardType IN ('role', 'bonus')),
    roleId     TEXT,
    amount     INTEGER,
    status     TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'granted', 'failed', 'revoked')),
    reason     TEXT,
    createdAt  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updatedAt  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (eventId, userId, awardType),
    CHECK (
        (awardType = 'role' AND roleId IS NOT NULL AND amount IS NULL)
        OR
        (awardType = 'bonus' AND roleId IS NULL AND amount IS NOT NULL AND amount BETWEEN 1 AND 10000)
    )
);

CREATE INDEX IF NOT EXISTS idx_event_awards_event_status
    ON EventAwards(eventId, status, createdAt DESC);
CREATE INDEX IF NOT EXISTS idx_event_awards_guild
    ON EventAwards(guildId);
