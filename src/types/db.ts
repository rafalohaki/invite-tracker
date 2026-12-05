export interface UserInviteRow {
    userId: string;
    guildId: string;
    inviteCode: string;
    createdAt: string;
    updatedAt: string;
}

export type JoinStatus = 'pending' | 'validated' | 'left_early' | 'flagged';

export interface TrackedJoinRow {
    id: number;
    guildId: string;
    inviteeId: string;
    inviterId: string;
    inviteCodeUsed: string;
    joinTimestamp: string;
    status: JoinStatus;
    validationTimestamp: string | null;
    leaveTimestamp: string | null;
    createdAt: string;
    updatedAt: string;
}

export type Locale = 'en' | 'pl' | 'custom';

export interface GuildConfigRow {
    guildId: string;
    validation_period_days: number | null;
    welcome_channel_id: string | null;
    welcome_template: string | null;
    locale: Locale | null;
    anti_cheat_window_days: number | null;
    min_account_age_days: number | null;
    log_channel_id: string | null;
    ranking_channel_id: string | null;
    ranking_message_id: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface BonusInviteRow {
    guildId: string;
    userId: string;
    amount: number;
    createdAt: string;
    updatedAt: string;
}

export interface RoleRewardRow {
    id: number;
    guildId: string;
    threshold: number;
    roleId: string;
    createdAt: string;
}

export interface JoinHistoryRow {
    id: number;
    guildId: string;
    userId: string;
    inviterId: string | null;
    inviteCodeUsed: string | null;
    joinTimestamp: string;
    leftTimestamp: string | null;
    flaggedAsRejoin: 0 | 1;
}

export type LeaderboardPeriod = 'all' | 'week' | 'month';

export interface LeaderboardEntryRow {
    inviterId: string;
    count: number;
}

export interface InviteLabelRow {
    guildId: string;
    inviteCode: string;
    label: string;
    autoRoleId: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface LabelSourceStatRow {
    label: string;
    count: number;
}

export type EventType = 'contest' | 'milestone' | 'custom';
export type EventCadence = 'monthly' | 'none';
export type EventStatus = 'scheduled' | 'active' | 'ended' | 'cancelled';
export type EventAwardType = 'role' | 'bonus';
export type EventAwardStatus = 'pending' | 'granted' | 'failed' | 'revoked';

export interface EventSeriesRow {
    id: string;
    guildId: string;
    name: string;
    type: EventType;
    cadence: EventCadence;
    dayOfMonth: number | null;
    durationDays: number;
    threshold: number | null;
    topN: number | null;
    rewardRoleId: string | null;
    rewardBonusInvites: number;
    announceChannelId: string | null;
    active: 0 | 1;
    createdAt: string;
    updatedAt: string;
}

export interface EventRow {
    id: string;
    seriesId: string | null;
    guildId: string;
    name: string;
    type: EventType;
    status: EventStatus;
    startsAt: string;
    endsAt: string;
    threshold: number | null;
    topN: number | null;
    rewardRoleId: string | null;
    rewardBonusInvites: number;
    announceChannelId: string | null;
    awardsPreparedAt: string | null;
    announcedStartAt: string | null;
    announcedEndAt: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface EventEntryRow {
    eventId: string;
    userId: string;
    score: number;
    note: string | null;
    updatedAt: string;
}

export interface EventAwardRow {
    id: string;
    eventId: string;
    guildId: string;
    userId: string;
    awardType: EventAwardType;
    roleId: string | null;
    amount: number | null;
    status: EventAwardStatus;
    reason: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface EventLeaderboardRow {
    userId: string;
    score: number;
}
