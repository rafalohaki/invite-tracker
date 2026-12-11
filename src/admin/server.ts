import type { Database } from 'bun:sqlite';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync } from 'node:fs';
import { z } from 'zod';
import { validateEnvSetting } from '@/config/env.ts';
import { KNOWN_SETTING_KEYS } from '@/config/settings.ts';
import { createDb } from '@/db/client.ts';
import type { EventInput, EventPatch, EventSeriesInput, EventSeriesPatch } from '@/db/repositories/events.ts';
import type { ConfigKey } from '@/db/repositories/guild-config.ts';
import { createRepositories } from '@/db/repositories/index.ts';
import { getEventRanking } from '@/services/event-ranking.ts';
import { applyEventAwards, prepareEventAwards } from '@/services/event-rewards.ts';
import { updateGuildRanking } from '@/services/ranking-channel.ts';
import type { EventSeriesRow } from '@/types/db.ts';
import type { AppClient } from '@/types/discord.ts';
import { toCsv } from '@/utils/csv.ts';
import { nextMonthlyStartUtc } from '@/utils/time.ts';

interface AdminEnv {
    DISCORD_TOKEN?: string;
    CLIENT_ID?: string;
    TEST_GUILD_ID?: string;
    ADMIN_IDS?: string;
    LOG_LEVEL?: string;
    VALIDATION_PERIOD_DAYS?: string;
    VALIDATION_CHECK_INTERVAL_MINUTES?: string;
    LOCALE_LANG?: string;
    ANTI_CHEAT_WINDOW_DAYS?: string;
    MIN_ACCOUNT_AGE_DAYS?: string;
    PERFORM_GUILD_DELETE_CLEANUP?: string;
    ADMIN_DB_PATH?: string;
    DATABASE_PATH?: string;
    ADMIN_TOKEN?: string;
    ADMIN_PORT?: string;
    ADMIN_HOST?: string;
}

const envVars = process.env as AdminEnv;
const BOOTSTRAP_CSS = new URL('../../node_modules/bootstrap/dist/css/bootstrap.min.css', import.meta.url);
const BOOTSTRAP_JS = new URL('../../node_modules/bootstrap/dist/js/bootstrap.bundle.min.js', import.meta.url);

export interface AdminAppOptions {
    token?: string;
    client?: AppClient;
    clientIp?: (req: Request) => string;
    allowInsecure?: boolean;
}

const ConfigUpdateSchema = z
    .object({
        validation_period_days: z.union([z.literal(null), z.coerce.number().int().min(0).max(365)]).optional(),
        welcome_channel_id: z
            .string()
            .regex(/^\d{17,20}$/)
            .nullable()
            .optional(),
        welcome_template: z.string().min(1).max(1000).nullable().optional(),
        locale: z.enum(['en', 'pl', 'custom']).nullable().optional(),
        anti_cheat_window_days: z.union([z.literal(null), z.coerce.number().int().min(0).max(365)]).optional(),
        min_account_age_days: z.union([z.literal(null), z.coerce.number().int().min(0).max(365)]).optional(),
        log_channel_id: z
            .string()
            .regex(/^\d{17,20}$/)
            .nullable()
            .optional(),
        ranking_channel_id: z
            .string()
            .regex(/^\d{17,20}$/)
            .nullable()
            .optional(),
    })
    .strict();

const SECURITY_CSP =
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function securityHeaders(): Record<string, string> {
    return {
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': SECURITY_CSP,
    };
}

function htmlPageResponse(body: string, status = 200, extra: Record<string, string> = {}): Response {
    return new Response(body, {
        status,
        headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            ...securityHeaders(),
            ...extra,
        },
    });
}

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            ...securityHeaders(),
            ...extraHeaders,
        },
    });
}

function rateLimited(message = 'too many attempts, try again later'): Response {
    return json({ error: message }, 429, {
        'retry-after': '60',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
    });
}

function payloadTooLarge(req: Request): boolean {
    const contentLength = Number(req.headers.get('content-length') ?? 0);
    return Number.isFinite(contentLength) && contentLength > 1_000_000;
}

async function parseJsonBody(req: Request): Promise<unknown | Response> {
    if (payloadTooLarge(req)) return json({ error: 'payload too large' }, 413);
    try {
        return await req.json();
    } catch {
        return json({ error: 'invalid json' }, 400);
    }
}

function decodePathId(value: string): string | null {
    try {
        return decodeURIComponent(value);
    } catch {
        return null;
    }
}

function isUuid(value: string): boolean {
    return z.uuid().safeParse(value).success;
}

function unauthorized(): Response {
    return json({ error: 'unauthorized' }, 401);
}

function hashToken(value: string): Buffer {
    return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqual(a: string, b: string): boolean {
    return timingSafeEqual(hashToken(a), hashToken(b));
}

function getClientIp(req: Request): string {
    const raw = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '';
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(raw) || /^[0-9a-fA-F:.]{2,45}$/.test(raw)) return raw.slice(0, 45);
    return 'local';
}

function sameOrigin(req: Request, url: URL): boolean {
    const origin = req.headers.get('origin');
    if (!origin) return true;
    try {
        return new URL(origin).host === new URL(url).host;
    } catch {
        return false;
    }
}

function getCookie(req: Request, name: string): string | null {
    const header = req.headers.get('cookie');
    if (!header) return null;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        const key = part.slice(0, idx).trim();
        if (key !== name) continue;
        try {
            return decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
            return null;
        }
    }
    return null;
}

function readGuildConfig(db: Database, guildId: string) {
    const repos = createRepositories(db);
    const row = repos.guildConfig.get(guildId);
    const settings = new Map(repos.appSettings.list().map((s) => [s.key, s.value]));
    const text = (key: keyof AdminEnv, fallback: string): string => settings.get(key) ?? envVars[key] ?? fallback;
    const num = (key: keyof AdminEnv, fallback: number): number => {
        const parsed = Number(text(key, String(fallback)));
        return Number.isFinite(parsed) ? parsed : fallback;
    };
    const defaults = {
        validation_period_days: num('VALIDATION_PERIOD_DAYS', 7),
        welcome_channel_id: null as string | null,
        welcome_template: null as string | null,
        locale: (['pl', 'custom'].includes(text('LOCALE_LANG', 'en')) ? text('LOCALE_LANG', 'en') : 'en') as
            | 'en'
            | 'pl'
            | 'custom',
        anti_cheat_window_days: num('ANTI_CHEAT_WINDOW_DAYS', 30),
        min_account_age_days: num('MIN_ACCOUNT_AGE_DAYS', 0),
        log_channel_id: null as string | null,
        ranking_channel_id: null as string | null,
    };
    return row
        ? {
              validation_period_days: row.validation_period_days ?? defaults.validation_period_days,
              welcome_channel_id: row.welcome_channel_id ?? defaults.welcome_channel_id,
              welcome_template: row.welcome_template ?? defaults.welcome_template,
              locale: row.locale ?? defaults.locale,
              anti_cheat_window_days: row.anti_cheat_window_days ?? defaults.anti_cheat_window_days,
              min_account_age_days: row.min_account_age_days ?? defaults.min_account_age_days,
              log_channel_id: row.log_channel_id ?? defaults.log_channel_id,
              ranking_channel_id: row.ranking_channel_id ?? defaults.ranking_channel_id,
              ranking_message_id: row.ranking_message_id ?? null,
              updatedAt: row.updatedAt,
          }
        : { ...defaults, updatedAt: null };
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function normalizeAdminInviteCode(input: string): string {
    let code = input.trim();
    for (const prefix of [
        'https://discord.gg/',
        'http://discord.gg/',
        'discord.gg/',
        'https://discord.com/invite/',
        'https://discordapp.com/invite/',
    ]) {
        if (code.toLowerCase().startsWith(prefix)) {
            code = code.slice(prefix.length);
            break;
        }
    }
    return code.split(/[?#\s/]/)[0] ?? '';
}

const LabelUpsertSchema = z
    .object({
        inviteCode: z.string().min(1).max(200),
        label: z.string().trim().min(1).max(50),
        autoRoleId: z
            .string()
            .regex(/^\d{17,20}$/)
            .nullable()
            .optional(),
    })
    .strict();

const RoleRewardCreateSchema = z
    .object({
        threshold: z.coerce.number().int().min(1).max(1000000),
        roleId: z.string().regex(/^\d{17,20}$/),
    })
    .strict();

const BonusAdjustSchema = z
    .object({
        userId: z.string().regex(/^\d{17,20}$/),
        delta: z.coerce
            .number()
            .int()
            .min(-10000)
            .max(10000)
            .refine((v) => v !== 0, 'delta must not be 0'),
    })
    .strict();

function csvResponse(filename: string, csv: string): Response {
    return new Response(csv, {
        headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="${filename}"`,
            'cache-control': 'no-store',
            ...securityHeaders(),
        },
    });
}

const SECRET_SETTING_KEYS = new Set(['DISCORD_TOKEN']);

function maskSetting(key: string, value: string): string {
    return SECRET_SETTING_KEYS.has(key) ? '********' : value;
}

function listGuildIds(db: Database): string[] {
    const rows = db
        .query<{ guildId: string }, []>(
            `SELECT guildId FROM GuildConfig
             UNION SELECT guildId FROM TrackedJoins
             UNION SELECT guildId FROM UserInvites
             UNION SELECT guildId FROM InviteLabels
             UNION SELECT guildId FROM RoleRewards
             UNION SELECT guildId FROM BonusInvites
             UNION SELECT guildId FROM JoinHistory
             ORDER BY guildId ASC`,
        )
        .all();
    return rows.map((r) => r.guildId);
}

function countRows(db: Database, table: string, guildId?: string): number {
    const row = guildId
        ? db.query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM ${table} WHERE guildId = ?`).get(guildId)
        : db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${table}`).get();
    return row?.c ?? 0;
}

function guildOverview(db: Database, guildId: string) {
    return {
        guildId,
        config: readGuildConfig(db, guildId),
        counts: {
            invites: countRows(db, 'UserInvites', guildId),
            trackedJoins: countRows(db, 'TrackedJoins', guildId),
            joinHistory: countRows(db, 'JoinHistory', guildId),
            labels: countRows(db, 'InviteLabels', guildId),
            roleRewards: countRows(db, 'RoleRewards', guildId),
            bonusInvites: countRows(db, 'BonusInvites', guildId),
        },
        statuses: db
            .query<{ status: string; c: number }, [string]>(
                'SELECT status, COUNT(*) AS c FROM TrackedJoins WHERE guildId = ? GROUP BY status ORDER BY status',
            )
            .all(guildId),
    };
}

function topInviters(db: Database, guildId: string, limit: number) {
    return db
        .query<
            { userId: string; inviteCode: string; joins: number; validated: number; bonus: number },
            [string, string, string, string, string, string, number]
        >(
            `SELECT u.userId,
                    COALESCE(ui.inviteCode, '') AS inviteCode,
                    COALESCE(j.joins, 0) AS joins,
                    COALESCE(j.validated, 0) AS validated,
                    COALESCE(b.amount, 0) AS bonus
             FROM (
                 SELECT userId FROM UserInvites WHERE guildId = ?
                 UNION SELECT userId FROM BonusInvites WHERE guildId = ? AND amount <> 0
                 UNION SELECT inviterId FROM TrackedJoins WHERE guildId = ?
             ) u
             LEFT JOIN UserInvites ui ON ui.guildId = ? AND ui.userId = u.userId
             LEFT JOIN (
                 SELECT inviterId AS userId,
                        COUNT(*) AS joins,
                        SUM(CASE WHEN status = 'validated' THEN 1 ELSE 0 END) AS validated
                 FROM TrackedJoins
                 WHERE guildId = ?
                 GROUP BY inviterId
             ) j ON j.userId = u.userId
             LEFT JOIN BonusInvites b ON b.guildId = ? AND b.userId = u.userId
             WHERE COALESCE(j.validated, 0) + COALESCE(b.amount, 0) > 0
             ORDER BY COALESCE(j.validated, 0) + COALESCE(b.amount, 0) DESC,
                      COALESCE(j.validated, 0) DESC,
                      u.userId ASC
             LIMIT ?`,
        )
        .all(guildId, guildId, guildId, guildId, guildId, guildId, limit);
}

function recentJoins(db: Database, guildId: string, limit: number) {
    return db
        .query<
            {
                id: number;
                inviteeId: string;
                inviterId: string;
                inviteCodeUsed: string;
                joinTimestamp: string;
                status: string;
                validationTimestamp: string | null;
                leaveTimestamp: string | null;
            },
            [string, number]
        >(
            `SELECT id, inviteeId, inviterId, inviteCodeUsed, joinTimestamp, status,
                    validationTimestamp, leaveTimestamp
             FROM TrackedJoins
             WHERE guildId = ?
             ORDER BY joinTimestamp DESC, id DESC
             LIMIT ?`,
        )
        .all(guildId, limit);
}

function inviteLabels(db: Database, guildId: string) {
    return db
        .query<{ inviteCode: string; label: string; autoRoleId: string | null; updatedAt: string }, [string]>(
            'SELECT inviteCode, label, autoRoleId, updatedAt FROM InviteLabels WHERE guildId = ? ORDER BY label ASC, inviteCode ASC',
        )
        .all(guildId);
}

function roleRewards(db: Database, guildId: string) {
    return db
        .query<{ threshold: number; roleId: string; createdAt: string }, [string]>(
            'SELECT threshold, roleId, createdAt FROM RoleRewards WHERE guildId = ? ORDER BY threshold ASC',
        )
        .all(guildId);
}

const SnowflakeSchema = z.string().regex(/^\d{17,20}$/);
const EventTypeSchema = z.enum(['contest', 'milestone', 'custom']);
const EventCadenceSchema = z.enum(['monthly', 'none']);
const EventStatusSchema = z.enum(['scheduled', 'active', 'ended', 'cancelled']);
const AwardStatusSchema = z.enum(['pending', 'granted', 'failed', 'revoked']);
const IsoUtcSchema = z.iso.datetime({ offset: true }).transform((v) => new Date(v).toISOString());

const EventFields = {
    name: z.string().trim().min(1).max(100),
    type: EventTypeSchema,
    startsAt: IsoUtcSchema,
    endsAt: IsoUtcSchema,
    threshold: z.number().int().min(1).max(1_000_000).nullable().optional(),
    topN: z.number().int().min(1).max(100).nullable().optional(),
    rewardRoleId: SnowflakeSchema.nullable().optional(),
    rewardBonusInvites: z.number().int().min(0).max(10_000).optional(),
    announceChannelId: SnowflakeSchema.nullable().optional(),
};
const EventCreateSchema = z
    .object(EventFields)
    .strict()
    .superRefine((value, ctx) => {
        if (Date.parse(value.startsAt) >= Date.parse(value.endsAt)) {
            ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'endsAt must be after startsAt' });
        }
        const hasReward = value.rewardRoleId != null || (value.rewardBonusInvites ?? 0) > 0;
        const hasCriteria = value.threshold != null || value.topN != null;
        if (value.type !== 'custom' && hasReward && !hasCriteria) {
            ctx.addIssue({
                code: 'custom',
                path: ['threshold'],
                message: 'threshold or topN is required when rewards are configured',
            });
        }
    });
const EventPatchSchema = z
    .object(EventFields)
    .omit({ type: true })
    .partial()
    .strict()
    .refine((value) => Object.keys(value).length > 0, 'empty patch');
const EventEntrySchema = z
    .object({
        score: z.number().int().min(-1_000_000).max(1_000_000),
        note: z.string().max(500).nullable().optional(),
    })
    .strict();
const SeriesFields = {
    name: z.string().trim().min(1).max(100),
    type: EventTypeSchema,
    cadence: EventCadenceSchema,
    dayOfMonth: z.number().int().min(1).max(28).nullable().optional(),
    durationDays: z.number().int().min(1).max(365),
    threshold: z.number().int().min(1).max(1_000_000).nullable().optional(),
    topN: z.number().int().min(1).max(100).nullable().optional(),
    rewardRoleId: SnowflakeSchema.nullable().optional(),
    rewardBonusInvites: z.number().int().min(0).max(10_000).optional(),
    announceChannelId: SnowflakeSchema.nullable().optional(),
    active: z.boolean().optional(),
};
const SeriesCreateSchema = z
    .object(SeriesFields)
    .strict()
    .superRefine((value, ctx) => {
        if (value.cadence === 'monthly' && value.dayOfMonth == null) {
            ctx.addIssue({
                code: 'custom',
                path: ['dayOfMonth'],
                message: 'dayOfMonth is required for monthly cadence',
            });
        }
        if (value.cadence === 'none' && value.dayOfMonth != null) {
            ctx.addIssue({
                code: 'custom',
                path: ['dayOfMonth'],
                message: 'dayOfMonth must be null when cadence is none',
            });
        }
        const hasReward = value.rewardRoleId != null || (value.rewardBonusInvites ?? 0) > 0;
        const hasCriteria = value.threshold != null || value.topN != null;
        if (value.type !== 'custom' && hasReward && !hasCriteria) {
            ctx.addIssue({
                code: 'custom',
                path: ['threshold'],
                message: 'threshold or topN is required when rewards are configured',
            });
        }
    });
const SeriesPatchSchema = z
    .object(SeriesFields)
    .partial()
    .strict()
    .refine((value) => Object.keys(value).length > 0, 'empty patch');

export interface AdminApp {
    fetch(req: Request): Promise<Response>;
}

export function createAdminApp(db: Database, options: AdminAppOptions = {}): AdminApp {
    if (!options.token && !options.allowInsecure) {
        throw new Error('createAdminApp requires a token (or allowInsecure: true for local development only)');
    }
    const repos = createRepositories(db);
    // Sessions live in memory only. A restart drops every session, so the operator
    // must log in again; the cookie never contains ADMIN_TOKEN itself.
    const sessions = new Map<string, number>();
    const sessionTtlMs = 24 * 60 * 60 * 1000;
    const sessionKey = (id: string): string => createHash('sha256').update(id, 'utf8').digest('hex');

    function purgeExpiredSessions(now = Date.now()): void {
        for (const [key, expiresAt] of sessions) {
            if (expiresAt <= now) sessions.delete(key);
        }
    }

    function createSession(): string {
        const id = randomUUID();
        sessions.set(sessionKey(id), Date.now() + sessionTtlMs);
        if (sessions.size > 500) purgeExpiredSessions();
        return id;
    }

    function hasValidSession(id: string | null): boolean {
        if (!id) return false;
        const key = sessionKey(id);
        const expiresAt = sessions.get(key);
        if (expiresAt === undefined) return false;
        if (expiresAt <= Date.now()) {
            sessions.delete(key);
            return false;
        }
        return true;
    }

    function destroySession(id: string | null): void {
        if (id) sessions.delete(sessionKey(id));
    }

    function checkAuth(req: Request): boolean {
        if (!options.token) return true;
        const header = req.headers.get('authorization') ?? '';
        if (header.startsWith('Bearer ') && safeEqual(header.slice(7), options.token)) return true;
        return hasValidSession(getCookie(req, 'admin_session'));
    }
    const loginAttempts = new Map<string, number[]>();
    const bearerFailures = new Map<string, number[]>();
    const clientIp = options.clientIp ?? ((req: Request) => getClientIp(req));
    const userNameCache = new Map<string, { name: string; username: string; expires: number }>();

    async function resolveUserNames(
        guildId: string,
        ids: string[],
    ): Promise<Map<string, { name: string; username: string }>> {
        const result = new Map<string, { name: string; username: string }>();
        const client = options.client;
        if (!client?.isReady()) return result;
        const unique = [...new Set(ids.filter((id) => /^\d{17,20}$/.test(id)))].slice(0, 200);
        const missing: string[] = [];
        const now = Date.now();
        for (const id of unique) {
            const cached = userNameCache.get(`${guildId}:${id}`);
            if (cached && cached.expires > now) {
                result.set(id, { name: cached.name, username: cached.username });
            } else {
                missing.push(id);
            }
        }
        if (!missing.length) return result;

        const guild = client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null));
        if (guild) {
            const members = await guild.members.fetch({ user: missing.slice(0, 100) }).catch(() => null);
            if (members) {
                for (const [id, member] of members) {
                    const name = member.nickname || member.user.globalName || member.user.username;
                    const username = member.user.username;
                    result.set(id, { name, username });
                    userNameCache.set(`${guildId}:${id}`, { name, username, expires: now + 5 * 60_000 });
                }
            }
        }

        const unresolved = missing.filter((id) => !result.has(id)).slice(0, 25);
        for (const id of unresolved) {
            const user = await client.users.fetch(id).catch(() => null);
            if (!user) continue;
            const name = user.globalName || user.username;
            const username = user.username;
            result.set(id, { name, username });
            userNameCache.set(`${guildId}:${id}`, { name, username, expires: now + 5 * 60_000 });
        }
        return result;
    }

    function pruneMap(bucket: Map<string, number[]>, now: number): void {
        for (const [k, v] of bucket) {
            const fresh = v.filter((t) => now - t < 60_000);
            if (fresh.length === 0) bucket.delete(k);
            else bucket.set(k, fresh);
        }
        if (bucket.size > 500) {
            let removed = 0;
            for (const k of bucket.keys()) {
                if (bucket.size <= 500) break;
                bucket.delete(k);
                removed++;
                if (removed > 1000) break;
            }
        }
    }

    function checkAuthRateLimit(req: Request): boolean {
        if (!options.token) return false;
        const key = `${clientIp(req)}`;
        const now = Date.now();
        pruneMap(bearerFailures, now);
        const attempts = (bearerFailures.get(key) ?? []).filter((t) => now - t < 60_000);
        bearerFailures.set(key, attempts);
        return attempts.length >= 20;
    }

    function recordAuthFailure(req: Request): void {
        const key = `${clientIp(req)}`;
        const now = Date.now();
        pruneMap(bearerFailures, now);
        const attempts = (bearerFailures.get(key) ?? []).filter((t) => now - t < 60_000);
        attempts.push(now);
        bearerFailures.set(key, attempts.slice(-20));
    }

    function clearAuthFailures(req: Request): void {
        bearerFailures.delete(`${clientIp(req)}`);
    }

    async function handleApi(req: Request, url: URL): Promise<Response> {
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
            if (!sameOrigin(req, url)) {
                return json({ error: 'invalid origin' }, 403);
            }
            const contentType = req.headers.get('content-type') ?? '';
            if (contentType && !contentType.includes('application/json')) {
                return json({ error: 'invalid content type' }, 415);
            }
        }
        if (!checkAuth(req)) {
            if (options.token) {
                const authHeader = req.headers.get('authorization') ?? '';
                const cookie = getCookie(req, 'admin_session');
                if (authHeader.startsWith('Bearer ') || cookie !== null) {
                    if (checkAuthRateLimit(req)) {
                        return rateLimited();
                    }
                    recordAuthFailure(req);
                }
            }
            return unauthorized();
        }
        clearAuthFailures(req);

        const guildMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/?$/);
        if (url.pathname === '/api/health') {
            try {
                db.query<{ ok: number }, []>('SELECT 1 AS ok').get();
                return json({ ok: true, db: 'sqlite' });
            } catch {
                return json({ ok: false, db: 'sqlite' }, 503);
            }
        }

        const settingsMatch = url.pathname.match(/^\/api\/settings\/([^/]+)\/?$/);
        if (url.pathname === '/api/settings' && req.method === 'GET') {
            const rows = repos.appSettings.list().filter((r) => KNOWN_SETTING_KEYS.has(r.key));
            return json({
                settings: rows.map((r) => ({
                    key: r.key,
                    value: maskSetting(r.key, r.value),
                    secret: SECRET_SETTING_KEYS.has(r.key),
                    updatedAt: r.updatedAt,
                })),
            });
        }
        if (url.pathname === '/api/settings' && req.method === 'PUT') {
            if (payloadTooLarge(req)) {
                return json({ error: 'payload too large' }, 413);
            }
            let body: unknown;
            try {
                body = await req.json();
            } catch {
                return json({ error: 'invalid json' }, 400);
            }
            const parsed = z
                .object({ key: z.string().regex(/^[A-Z_][A-Z0-9_]*$/), value: z.string().min(1).max(4096) })
                .safeParse(body);
            if (!parsed.success) {
                return json({ error: 'validation', issues: parsed.error.issues }, 400);
            }
            if (!KNOWN_SETTING_KEYS.has(parsed.data.key)) {
                return json({ error: 'unknown setting key' }, 400);
            }
            const validationError = validateEnvSetting(parsed.data.key, parsed.data.value);
            if (validationError) {
                return json({ error: 'validation', message: validationError }, 400);
            }
            repos.appSettings.set(parsed.data.key, parsed.data.value);
            return json({ ok: true, key: parsed.data.key });
        }
        if (settingsMatch?.[1]) {
            let key: string;
            try {
                key = decodeURIComponent(settingsMatch[1]);
            } catch {
                return json({ error: 'invalid key' }, 400);
            }
            if (!KNOWN_SETTING_KEYS.has(key)) {
                return json({ error: 'unknown setting key' }, 400);
            }
            if (req.method === 'DELETE') {
                const changes = repos.appSettings.delete(key);
                if (changes === 0) return json({ error: 'not found' }, 404);
                return json({ deleted: true, key });
            }
        }

        if (url.pathname === '/api/overview' && req.method === 'GET') {
            const guildCount = listGuildIds(db).length;
            return json({
                guilds: guildCount,
                counts: {
                    guilds: guildCount,
                    invites: countRows(db, 'UserInvites'),
                    trackedJoins: countRows(db, 'TrackedJoins'),
                    joinHistory: countRows(db, 'JoinHistory'),
                    labels: countRows(db, 'InviteLabels'),
                    roleRewards: countRows(db, 'RoleRewards'),
                    bonusInvites: countRows(db, 'BonusInvites'),
                    settings: countRows(db, 'AppSettings'),
                },
            });
        }

        const detailMatch = url.pathname.match(
            /^\/api\/guilds\/([^/]+)\/(overview|invites|joins|labels|role-rewards)\/?$/,
        );
        if (detailMatch?.[1] && detailMatch[2] && req.method === 'GET') {
            let guildId: string;
            try {
                guildId = decodeURIComponent(detailMatch[1]);
            } catch {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) {
                return json({ error: 'invalid guild id' }, 400);
            }
            const limitRaw = Number(url.searchParams.get('limit') ?? 50);
            const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50;
            switch (detailMatch[2]) {
                case 'overview':
                    return json(guildOverview(db, guildId));
                case 'invites': {
                    const inviters = topInviters(db, guildId, limit);
                    const names = await resolveUserNames(
                        guildId,
                        inviters.map((row) => row.userId),
                    );
                    return json({
                        guildId,
                        inviters: inviters.map((row) => ({
                            ...row,
                            displayName: names.get(row.userId)?.name ?? null,
                            username: names.get(row.userId)?.username ?? null,
                        })),
                    });
                }
                case 'joins': {
                    const joins = recentJoins(db, guildId, limit);
                    const names = await resolveUserNames(
                        guildId,
                        joins.flatMap((row) => [row.inviteeId, row.inviterId]),
                    );
                    return json({
                        guildId,
                        joins: joins.map((row) => ({
                            ...row,
                            inviteeName: names.get(row.inviteeId)?.name ?? null,
                            inviterName: names.get(row.inviterId)?.name ?? null,
                        })),
                    });
                }
                case 'labels':
                    return json({ guildId, labels: inviteLabels(db, guildId) });
                case 'role-rewards':
                    return json({ guildId, roleRewards: roleRewards(db, guildId) });
            }
        }

        if (url.pathname === '/api/guilds' && req.method === 'GET') {
            return json({ guilds: listGuildIds(db) });
        }

        // ------------------------------------------------------------- events

        const seriesBaseMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/event-series\/?$/);
        if (seriesBaseMatch?.[1] && (req.method === 'GET' || req.method === 'POST')) {
            const guildId = decodePathId(seriesBaseMatch[1]);
            if (!guildId || !/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            if (req.method === 'GET') {
                return json({ guildId, series: repos.events.listSeries(guildId) });
            }
            const body = await parseJsonBody(req);
            if (body instanceof Response) return body;
            const parsed = SeriesCreateSchema.safeParse(body);
            if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
            let series: EventSeriesRow;
            try {
                series = repos.events.createSeries(guildId, parsed.data as EventSeriesInput);
            } catch (err) {
                return json(
                    { error: 'series create failed', message: err instanceof Error ? err.message : String(err) },
                    409,
                );
            }
            const now = new Date();
            const startsAt =
                series.cadence === 'monthly'
                    ? nextMonthlyStartUtc(series.dayOfMonth ?? 1, series.durationDays, now)
                    : now.toISOString();
            const endsAt = new Date(Date.parse(startsAt) + series.durationDays * 86_400_000).toISOString();
            try {
                const event = repos.events.createEvent(guildId, {
                    seriesId: series.id,
                    name: series.name,
                    type: series.type,
                    startsAt,
                    endsAt,
                    threshold: series.threshold,
                    topN: series.topN,
                    rewardRoleId: series.rewardRoleId,
                    rewardBonusInvites: series.rewardBonusInvites,
                    announceChannelId: series.announceChannelId,
                });
                return json({ guildId, series, event }, 201);
            } catch (err) {
                repos.events.deleteSeries(guildId, series.id);
                return json(
                    { error: 'series event create failed', message: err instanceof Error ? err.message : String(err) },
                    500,
                );
            }
        }

        const seriesOneMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/event-series\/([^/]+)\/?$/);
        if (seriesOneMatch?.[1] && seriesOneMatch[2] && (req.method === 'PATCH' || req.method === 'DELETE')) {
            const guildId = decodePathId(seriesOneMatch[1]);
            const seriesId = decodePathId(seriesOneMatch[2]);
            if (!guildId || !/^\d{17,20}$/.test(guildId) || !seriesId || !isUuid(seriesId)) {
                return json({ error: 'invalid id' }, 400);
            }
            if (req.method === 'DELETE') {
                const changes = repos.events.deleteSeries(guildId, seriesId);
                if (changes === 0) return json({ error: 'not found' }, 404);
                return json({ deleted: true, seriesId });
            }
            const body = await parseJsonBody(req);
            if (body instanceof Response) return body;
            const parsed = SeriesPatchSchema.safeParse(body);
            if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
            const current = repos.events.getSeries(guildId, seriesId);
            if (!current) return json({ error: 'not found' }, 404);
            const merged = { ...current, ...parsed.data };
            if (merged.cadence === 'monthly' && merged.dayOfMonth == null) {
                return json({ error: 'validation', message: 'dayOfMonth is required for monthly cadence' }, 400);
            }
            if (merged.cadence === 'none' && merged.dayOfMonth != null) {
                return json({ error: 'validation', message: 'dayOfMonth must be null when cadence is none' }, 400);
            }
            const hasReward = merged.rewardRoleId != null || (merged.rewardBonusInvites ?? 0) > 0;
            const hasCriteria = merged.threshold != null || merged.topN != null;
            if (merged.type !== 'custom' && hasReward && !hasCriteria) {
                return json(
                    { error: 'validation', message: 'threshold or topN is required when rewards are configured' },
                    400,
                );
            }
            let series: EventSeriesRow | null;
            try {
                series = repos.events.updateSeries(guildId, seriesId, parsed.data as EventSeriesPatch);
            } catch (err) {
                return json({ error: 'validation', message: err instanceof Error ? err.message : String(err) }, 400);
            }
            if (!series) return json({ error: 'not found' }, 404);
            return json({ guildId, series });
        }

        const eventsBaseMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/events\/?$/);
        if (eventsBaseMatch?.[1] && (req.method === 'GET' || req.method === 'POST')) {
            const guildId = decodePathId(eventsBaseMatch[1]);
            if (!guildId || !/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            if (req.method === 'GET') {
                const statusRaw = url.searchParams.get('status');
                const typeRaw = url.searchParams.get('type');
                if (statusRaw && !EventStatusSchema.safeParse(statusRaw).success) {
                    return json({ error: 'invalid status' }, 400);
                }
                if (typeRaw && !EventTypeSchema.safeParse(typeRaw).success) {
                    return json({ error: 'invalid type' }, 400);
                }
                const limitRaw = Number(url.searchParams.get('limit') ?? 100);
                const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 100;
                const offsetRaw = Number(url.searchParams.get('offset') ?? 0);
                const offset = Number.isFinite(offsetRaw) ? Math.max(Math.trunc(offsetRaw), 0) : 0;
                const events = repos.events.listEvents(guildId, {
                    status: (statusRaw as never) ?? undefined,
                    type: (typeRaw as never) ?? undefined,
                    limit,
                    offset,
                });
                return json({ guildId, events, limit, offset, hasMore: events.length === limit });
            }
            const body = await parseJsonBody(req);
            if (body instanceof Response) return body;
            const parsed = EventCreateSchema.safeParse(body);
            if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
            const event = repos.events.createEvent(guildId, parsed.data as EventInput);
            return json({ guildId, event }, 201);
        }

        const eventActionMatch = url.pathname.match(
            /^\/api\/guilds\/([^/]+)\/events\/([^/]+)\/(start|end|cancel|apply-rewards|leaderboard|awards)\/?$/,
        );
        if (eventActionMatch?.[1] && eventActionMatch[2] && eventActionMatch[3]) {
            const guildId = decodePathId(eventActionMatch[1]);
            const eventId = decodePathId(eventActionMatch[2]);
            if (!guildId || !/^\d{17,20}$/.test(guildId) || !eventId || !isUuid(eventId)) {
                return json({ error: 'invalid id' }, 400);
            }
            const action = eventActionMatch[3];
            const event = repos.events.getEvent(guildId, eventId);
            if (!event) return json({ error: 'not found' }, 404);

            if (action === 'leaderboard' && req.method === 'GET') {
                const ranking = getEventRanking(repos.events, guildId, eventId);
                if (!ranking) return json({ error: 'not found' }, 404);
                const names = await resolveUserNames(
                    guildId,
                    ranking.entries.map((entry) => entry.userId),
                );
                const withNames = (entry: { userId: string; rank: number; score: number }) => ({
                    ...entry,
                    displayName: names.get(entry.userId)?.name ?? null,
                    username: names.get(entry.userId)?.username ?? null,
                });
                return json({
                    eventId,
                    type: event.type,
                    generatedAt: new Date().toISOString(),
                    entries: ranking.entries.map(withNames),
                    qualifiers: ranking.qualifiers.map(withNames),
                });
            }

            if (action === 'awards' && req.method === 'GET') {
                const statusRaw = url.searchParams.get('status');
                if (statusRaw && !AwardStatusSchema.safeParse(statusRaw).success) {
                    return json({ error: 'invalid award status' }, 400);
                }
                const awards = repos.events.listAwards(guildId, eventId, statusRaw ? (statusRaw as never) : undefined);
                const names = await resolveUserNames(
                    guildId,
                    awards.map((award) => award.userId),
                );
                return json({
                    eventId,
                    counts: repos.events.countAwardsByStatus(guildId, eventId),
                    awards: awards.map((award) => ({
                        ...award,
                        displayName: names.get(award.userId)?.name ?? null,
                        username: names.get(award.userId)?.username ?? null,
                    })),
                });
            }

            if (req.method !== 'POST') return json({ error: 'invalid method' }, 405);
            const now = new Date().toISOString();
            if (action === 'start') {
                if (event.status !== 'scheduled') return json({ error: 'event not scheduled' }, 409);
                if (Date.parse(event.startsAt) > Date.now()) return json({ error: 'event not due' }, 409);
                if (Date.parse(event.endsAt) <= Date.now()) return json({ error: 'event expired' }, 409);
                const started = repos.events.startEvent(guildId, eventId, now);
                if (!started) return json({ error: 'event state changed' }, 409);
                return json({ guildId, event: started });
            }
            if (action === 'end') {
                if (event.status !== 'active') return json({ error: 'event not active' }, 409);
                const ended = repos.events.endEvent(guildId, eventId, now);
                if (!ended) return json({ error: 'event state changed' }, 409);
                return json({ guildId, event: ended });
            }
            if (action === 'cancel') {
                if (event.status !== 'scheduled' && event.status !== 'active') {
                    return json({ error: 'event already closed' }, 409);
                }
                const cancelled = repos.events.cancelEvent(guildId, eventId, now);
                if (!cancelled) return json({ error: 'event state changed' }, 409);
                return json({ guildId, event: cancelled });
            }
            if (action === 'apply-rewards') {
                if (event.status !== 'ended') return json({ error: 'event not ended' }, 409);
                const retried = repos.events.resetFailedAwards(guildId, eventId);
                const prepared = prepareEventAwards(repos.events, guildId, eventId);
                const granted = options.client
                    ? await applyEventAwards(options.client, { db, repos }, guildId, eventId)
                    : null;
                return json({
                    eventId,
                    prepared,
                    retried,
                    granted,
                    awards: repos.events.listAwards(guildId, eventId),
                    counts: repos.events.countAwardsByStatus(guildId, eventId),
                });
            }
        }

        const eventEntryMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/events\/([^/]+)\/entries\/([^/]+)\/?$/);
        if (
            eventEntryMatch?.[1] &&
            eventEntryMatch[2] &&
            eventEntryMatch[3] &&
            (req.method === 'PUT' || req.method === 'DELETE')
        ) {
            const guildId = decodePathId(eventEntryMatch[1]);
            const eventId = decodePathId(eventEntryMatch[2]);
            const userId = decodePathId(eventEntryMatch[3]);
            if (
                !guildId ||
                !/^\d{17,20}$/.test(guildId) ||
                !eventId ||
                !isUuid(eventId) ||
                !userId ||
                !/^\d{17,20}$/.test(userId)
            ) {
                return json({ error: 'invalid id' }, 400);
            }
            const event = repos.events.getEvent(guildId, eventId);
            if (!event) return json({ error: 'not found' }, 404);
            if (event.type !== 'custom') return json({ error: 'not a custom event' }, 409);
            if (event.status === 'ended' || event.status === 'cancelled') {
                return json({ error: 'event closed' }, 409);
            }
            if (req.method === 'DELETE') {
                const changes = repos.events.removeEntry(eventId, userId);
                if (changes === 0) return json({ error: 'not found' }, 404);
                return json({ deleted: true, eventId, userId });
            }
            const body = await parseJsonBody(req);
            if (body instanceof Response) return body;
            const parsed = EventEntrySchema.safeParse(body);
            if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
            const entry = repos.events.upsertEntry(eventId, userId, parsed.data.score, parsed.data.note ?? null);
            return json({ guildId, eventId, entry });
        }

        const eventOneMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/events\/([^/]+)\/?$/);
        if (eventOneMatch?.[1] && eventOneMatch[2]) {
            const guildId = decodePathId(eventOneMatch[1]);
            const eventId = decodePathId(eventOneMatch[2]);
            if (!guildId || !/^\d{17,20}$/.test(guildId) || !eventId || !isUuid(eventId)) {
                return json({ error: 'invalid id' }, 400);
            }
            const event = repos.events.getEvent(guildId, eventId);
            if (!event) return json({ error: 'not found' }, 404);
            if (req.method === 'GET') return json({ guildId, event });
            if (req.method === 'DELETE') {
                if (event.status !== 'scheduled' && event.status !== 'cancelled') {
                    return json({ error: 'only scheduled or cancelled events can be deleted' }, 409);
                }
                if (event.status === 'scheduled' && Date.parse(event.startsAt) <= Date.now()) {
                    return json({ error: 'event already due' }, 409);
                }
                if (
                    repos.events.listEntries(eventId).length > 0 ||
                    repos.events.listAwards(guildId, eventId).length > 0
                ) {
                    return json({ error: 'event has data' }, 409);
                }
                const changes = repos.events.deleteEvent(guildId, eventId);
                if (changes === 0) return json({ error: 'not found' }, 404);
                return json({ deleted: true, eventId });
            }
            if (req.method === 'PATCH') {
                if (event.status !== 'scheduled') return json({ error: 'event locked' }, 409);
                const body = await parseJsonBody(req);
                if (body instanceof Response) return body;
                const parsed = EventPatchSchema.safeParse(body);
                if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
                const merged = { ...event, ...parsed.data };
                const mergedStartsAt = merged.startsAt ?? event.startsAt;
                const mergedEndsAt = merged.endsAt ?? event.endsAt;
                if (Date.parse(mergedStartsAt) >= Date.parse(mergedEndsAt)) {
                    return json({ error: 'validation', message: 'endsAt must be after startsAt' }, 400);
                }
                const hasReward = merged.rewardRoleId != null || (merged.rewardBonusInvites ?? 0) > 0;
                const hasCriteria = merged.threshold != null || merged.topN != null;
                if (merged.type !== 'custom' && hasReward && !hasCriteria) {
                    return json(
                        { error: 'validation', message: 'threshold or topN is required when rewards are configured' },
                        400,
                    );
                }
                const updated = repos.events.updateEvent(guildId, eventId, parsed.data as EventPatch);
                if (!updated) return json({ error: 'event locked' }, 409);
                return json({ guildId, event: updated });
            }
        }

        const labelMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/labels\/?$/);
        if (labelMatch?.[1] && req.method === 'PUT') {
            let guildId: string;
            try {
                guildId = decodeURIComponent(labelMatch[1]);
            } catch {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            if (payloadTooLarge(req)) return json({ error: 'payload too large' }, 413);
            let body: unknown;
            try {
                body = await req.json();
            } catch {
                return json({ error: 'invalid json' }, 400);
            }
            const parsed = LabelUpsertSchema.safeParse(body);
            if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
            const rawCode = parsed.data.inviteCode.trim();
            const lowered = rawCode.toLowerCase();
            let stripped = rawCode;
            for (const prefix of [
                'https://discord.gg/',
                'http://discord.gg/',
                'discord.gg/',
                'https://discord.com/invite/',
                'https://discordapp.com/invite/',
            ]) {
                if (lowered.startsWith(prefix)) {
                    stripped = rawCode.slice(prefix.length);
                    break;
                }
            }
            if (/[?#\s/]/.test(stripped)) {
                return json({ error: 'validation', message: 'invalid invite code' }, 400);
            }
            const code = normalizeAdminInviteCode(parsed.data.inviteCode);
            if (!/^[A-Za-z0-9-_]{2,32}$/.test(code)) {
                return json({ error: 'validation', message: 'invalid invite code' }, 400);
            }
            const autoRoleId = parsed.data.autoRoleId ?? null;
            repos.inviteLabels.upsert(guildId, code, parsed.data.label, autoRoleId);
            return json({ guildId, label: repos.inviteLabels.get(guildId, code) });
        }

        const labelDeleteMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/labels\/([^/]+)\/?$/);
        if (labelDeleteMatch?.[1] && labelDeleteMatch[2] && req.method === 'DELETE') {
            let guildId: string;
            let code: string;
            try {
                guildId = decodeURIComponent(labelDeleteMatch[1]);
                code = normalizeAdminInviteCode(decodeURIComponent(labelDeleteMatch[2]));
            } catch {
                return json({ error: 'invalid id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            if (!/^[A-Za-z0-9-_]{2,32}$/.test(code)) {
                return json({ error: 'validation', message: 'invalid invite code' }, 400);
            }
            const changes = repos.inviteLabels.remove(guildId, code);
            if (changes === 0) return json({ error: 'not found' }, 404);
            return json({ deleted: true, guildId, inviteCode: code });
        }

        const rewardMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/role-rewards\/?$/);
        if (rewardMatch?.[1] && req.method === 'POST') {
            let guildId: string;
            try {
                guildId = decodeURIComponent(rewardMatch[1]);
            } catch {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            if (payloadTooLarge(req)) return json({ error: 'payload too large' }, 413);
            let body: unknown;
            try {
                body = await req.json();
            } catch {
                return json({ error: 'invalid json' }, 400);
            }
            const parsed = RoleRewardCreateSchema.safeParse(body);
            if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
            try {
                repos.roleRewards.add(guildId, parsed.data.threshold, parsed.data.roleId);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (/UNIQUE|unique|constraint/i.test(message)) {
                    return json({ error: 'duplicate threshold' }, 409);
                }
                throw error;
            }
            return json({ guildId, threshold: parsed.data.threshold, roleId: parsed.data.roleId }, 201);
        }

        const rewardDeleteMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/role-rewards\/([^/]+)\/?$/);
        if (rewardDeleteMatch?.[1] && rewardDeleteMatch[2] && req.method === 'DELETE') {
            let guildId: string;
            try {
                guildId = decodeURIComponent(rewardDeleteMatch[1]);
            } catch {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            const rawThreshold = rewardDeleteMatch[2];
            if (!/^\d+$/.test(rawThreshold)) return json({ error: 'invalid threshold' }, 400);
            const threshold = Number(rawThreshold);
            if (!Number.isInteger(threshold) || threshold < 1 || threshold > 1000000) {
                return json({ error: 'invalid threshold' }, 400);
            }
            const changes = repos.roleRewards.removeByThreshold(guildId, threshold);
            if (changes === 0) return json({ error: 'not found' }, 404);
            return json({ deleted: true, guildId, threshold });
        }

        const bonusMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/bonus\/?$/);
        if (bonusMatch?.[1] && req.method === 'POST') {
            let guildId: string;
            try {
                guildId = decodeURIComponent(bonusMatch[1]);
            } catch {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            if (payloadTooLarge(req)) return json({ error: 'payload too large' }, 413);
            let body: unknown;
            try {
                body = await req.json();
            } catch {
                return json({ error: 'invalid json' }, 400);
            }
            const parsed = BonusAdjustSchema.safeParse(body);
            if (!parsed.success) return json({ error: 'validation', issues: parsed.error.issues }, 400);
            const total = repos.bonusInvites.adjust(guildId, parsed.data.userId, parsed.data.delta);
            const validated = repos.trackedJoins.countByStatus(guildId, parsed.data.userId, 'validated');
            return json({
                guildId,
                userId: parsed.data.userId,
                delta: parsed.data.delta,
                bonus: total,
                validated,
                total: total + validated,
            });
        }

        const bonusGetMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/bonus\/([^/]+)\/?$/);
        if (bonusGetMatch?.[1] && bonusGetMatch[2] && req.method === 'GET') {
            let guildId: string;
            let userId: string;
            try {
                guildId = decodeURIComponent(bonusGetMatch[1]);
                userId = decodeURIComponent(bonusGetMatch[2]);
            } catch {
                return json({ error: 'invalid id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(userId)) {
                return json({ error: 'invalid id' }, 400);
            }
            const bonus = repos.bonusInvites.get(guildId, userId);
            const validated = repos.trackedJoins.countByStatus(guildId, userId, 'validated');
            return json({ guildId, userId, bonus, validated, total: bonus + validated });
        }

        const exportMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/export\/?$/);
        if (exportMatch?.[1] && req.method === 'GET') {
            let guildId: string;
            try {
                guildId = decodeURIComponent(exportMatch[1]);
            } catch {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) return json({ error: 'invalid guild id' }, 400);
            const type = url.searchParams.get('type') ?? 'leaderboard';
            if (type !== 'leaderboard' && type !== 'joins') return json({ error: 'invalid export type' }, 400);
            const limitRaw = Number(url.searchParams.get('limit') ?? 200);
            const max = type === 'joins' ? 5000 : 1000;
            const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), max) : 200;
            if (type === 'leaderboard') {
                const rows = topInviters(db, guildId, limit);
                const csv = toCsv(
                    ['rank', 'userId', 'inviteCode', 'joins', 'validated', 'bonus', 'total'],
                    rows.map((r, i) => [
                        i + 1,
                        r.userId,
                        r.inviteCode,
                        r.joins,
                        r.validated,
                        r.bonus,
                        r.validated + r.bonus,
                    ]),
                );
                return csvResponse(`guild-${guildId}-leaderboard.csv`, csv);
            }
            const rows = recentJoins(db, guildId, limit);
            const csv = toCsv(
                ['inviteeId', 'inviterId', 'inviteCode', 'status', 'joinedAt', 'validatedAt', 'leftAt'],
                rows.map((r) => [
                    r.inviteeId,
                    r.inviterId,
                    r.inviteCodeUsed,
                    r.status,
                    r.joinTimestamp,
                    r.validationTimestamp ?? '',
                    r.leaveTimestamp ?? '',
                ]),
            );
            return csvResponse(`guild-${guildId}-joins.csv`, csv);
        }

        if (guildMatch?.[1]) {
            let guildId: string;
            try {
                guildId = decodeURIComponent(guildMatch[1]);
            } catch {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (!/^\d{17,20}$/.test(guildId)) {
                return json({ error: 'invalid guild id' }, 400);
            }
            if (req.method === 'GET') {
                return json({ guildId, config: readGuildConfig(db, guildId) });
            }
            if (req.method === 'PUT') {
                if (payloadTooLarge(req)) {
                    return json({ error: 'payload too large' }, 413);
                }
                let body: unknown;
                try {
                    body = await req.json();
                } catch {
                    return json({ error: 'invalid json' }, 400);
                }
                const parsed = ConfigUpdateSchema.safeParse(body);
                if (!parsed.success) {
                    return json({ error: 'validation', issues: parsed.error.issues }, 400);
                }
                const applyConfig = db.transaction(() => {
                    if (parsed.data.validation_period_days !== undefined) {
                        repos.guildConfig.set(
                            guildId,
                            'validation_period_days' as ConfigKey,
                            parsed.data.validation_period_days,
                        );
                    }
                    if (parsed.data.welcome_channel_id !== undefined) {
                        repos.guildConfig.set(guildId, 'welcome_channel_id', parsed.data.welcome_channel_id);
                    }
                    if (parsed.data.welcome_template !== undefined) {
                        repos.guildConfig.set(guildId, 'welcome_template', parsed.data.welcome_template);
                    }
                    if (parsed.data.locale !== undefined) {
                        repos.guildConfig.set(guildId, 'locale', parsed.data.locale);
                    }
                    if (parsed.data.anti_cheat_window_days !== undefined) {
                        repos.guildConfig.set(guildId, 'anti_cheat_window_days', parsed.data.anti_cheat_window_days);
                    }
                    if (parsed.data.min_account_age_days !== undefined) {
                        repos.guildConfig.set(guildId, 'min_account_age_days', parsed.data.min_account_age_days);
                    }
                    if (parsed.data.log_channel_id !== undefined) {
                        repos.guildConfig.set(guildId, 'log_channel_id', parsed.data.log_channel_id);
                    }
                    if (parsed.data.ranking_channel_id !== undefined) {
                        repos.guildConfig.set(guildId, 'ranking_channel_id', parsed.data.ranking_channel_id);
                    }
                });
                applyConfig();
                const savedConfig = readGuildConfig(db, guildId);
                let rankingWarning: string | null = null;
                if (savedConfig.ranking_channel_id) {
                    if (!options.client) {
                        rankingWarning =
                            'Bot nie jest podłączony: ranking kanału zostanie utworzony po restarcie bota.';
                    } else {
                        const updated = await updateGuildRanking(
                            options.client,
                            { db, repos },
                            guildId,
                            savedConfig.ranking_channel_id,
                            savedConfig.ranking_message_id ?? null,
                        );
                        if (!updated) {
                            rankingWarning =
                                'Nie udało się zaktualizować rankingu kanału — bot spróbuje ponownie później.';
                        }
                    }
                }
                return json({ guildId, config: savedConfig, ...(rankingWarning ? { rankingWarning } : {}) });
            }
            if (req.method === 'DELETE') {
                repos.guildConfig.deleteForGuild(guildId);
                return json({ deleted: true });
            }
        }

        return json({ error: 'not found' }, 404);
    }

    const settingMeta: Record<
        string,
        { label: string; hint: string; type: 'text' | 'password' | 'number'; required?: boolean }
    > = {
        DISCORD_TOKEN: {
            label: 'Discord bot token (wymagane)',
            hint: 'Wymagane do startu bota. Wklej token z Discord Developer Portal → Bot → Reset Token.',
            type: 'password',
            required: true,
        },
        CLIENT_ID: {
            label: 'Discord application ID (wymagane)',
            hint: 'Wymagane do startu bota. Application ID z Discord Developer Portal → General Information.',
            type: 'text',
            required: true,
        },
        TEST_GUILD_ID: { label: 'Test guild ID', hint: 'Opcjonalnie: 17–20 cyfr ID serwera testowego.', type: 'text' },
        ADMIN_IDS: {
            label: 'Admin user IDs',
            hint: 'Opcjonalnie: ID użytkowników Discord, oddzielone przecinkami.',
            type: 'text',
        },
        LOG_LEVEL: { label: 'Log level', hint: 'DEBUG | INFO | WARN | ERROR', type: 'text' },
        LOCALE_LANG: { label: 'Default locale', hint: 'en | pl | custom', type: 'text' },
        VALIDATION_PERIOD_DAYS: { label: 'Okres walidacji (dni)', hint: '0–365 dni.', type: 'number' },
        VALIDATION_CHECK_INTERVAL_MINUTES: {
            label: 'Validation check interval (min)',
            hint: '1–1440 minut.',
            type: 'number',
        },
        ANTI_CHEAT_WINDOW_DAYS: { label: 'Okno anty-cheat (dni)', hint: '0–365 dni.', type: 'number' },
        MIN_ACCOUNT_AGE_DAYS: {
            label: 'Minimum account age (days)',
            hint: '0–365 dni; 0 = wyłączone.',
            type: 'number',
        },
        PERFORM_GUILD_DELETE_CLEANUP: { label: 'Guild delete cleanup', hint: 'true | false', type: 'text' },
    };
    const settingOptions = [...KNOWN_SETTING_KEYS]
        .map((key) => {
            const meta = settingMeta[key];
            const label = meta ? `${key} — ${meta.label}` : key;
            const hint = escapeHtml(meta?.hint ?? '');
            const type = meta?.type ?? 'text';
            const required = meta?.required ? ' data-required="1"' : '';
            return `<option value="${key}" data-hint="${hint}" data-type="${type}"${required}>${escapeHtml(label)}</option>`;
        })
        .join('');
    const html = `<!doctype html>
<html lang="pl" data-bs-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Invite Tracker Admin</title>
<link rel="stylesheet" href="/assets/bootstrap.min.css" />
<script src="/assets/bootstrap.bundle.min.js"></script>
<style>
pre.json { max-height: 60vh; overflow: auto; background: var(--bs-tertiary-bg); padding: 1rem; border-radius: .5rem; overflow-wrap: anywhere; }
.guild-item { cursor: pointer; }
#guildList { max-height: 16rem; overflow: auto; }
#settingsList table { min-width: 28rem; }
[data-section] { scroll-margin-top: 1rem; }
</style>
</head>
<body data-bs-spy="scroll" data-bs-target="#sectionNav" data-bs-root-margin="0px 0px -70%" tabindex="0">
<nav class="navbar bg-body-tertiary border-bottom mb-4">
  <div class="container">
    <span class="navbar-brand mb-0 h1">Invite Tracker Admin</span>
    <div class="d-flex align-items-center gap-2">
      <button id="themeToggle" class="btn btn-sm btn-outline-secondary" type="button" title="Zmień motyw" aria-label="Zmień motyw">☀</button>
      <form method="post" action="/logout"><button class="btn btn-sm btn-outline-secondary" type="submit">Logout</button></form>
    </div>
  </div>
</nav>
<main class="container-xxl pb-5">
  <div class="row g-4">
    <aside class="col-lg-3 col-xl-2">
      <div class="position-sticky" style="top: 1rem">
        <div class="card shadow-sm">
          <div class="card-body p-2">
            <div class="text-uppercase small text-body-secondary fw-semibold px-2 mb-2">Nawigacja</div>
            <nav id="sectionNav" class="nav flex-column gap-1" aria-label="Sekcje">
              <a class="nav-link rounded" href="#overview">Podsumowanie</a>
              <a class="nav-link rounded" href="#guilds">Serwery</a>
              <a class="nav-link rounded" href="#config">Konfiguracja</a>
              <a class="nav-link rounded" href="#settings">Ustawienia</a>
              <a class="nav-link rounded" href="#guild-data">Dane serwera</a>
              <a class="nav-link rounded" href="#manage">Zarządzanie</a>
              <a class="nav-link rounded" href="#events">Eventy</a>
            </nav>
          </div>
        </div>
      </div>
    </aside>
    <div class="col-lg-9 col-xl-10">
      <div class="alert alert-secondary d-flex flex-wrap justify-content-between align-items-center gap-2" role="status">
        <span><span class="text-body-secondary">Aktywny serwer:</span> <strong id="currentGuildBannerValue">—</strong></span>
        <span class="badge text-bg-secondary" id="currentGuildBannerHint">wybierz z listy</span>
      </div>

  <div class="alert alert-info" role="note">
    <strong>Jak zacząć:</strong> wybierz serwer w sekcji <strong>Serwery</strong>, uzupełnij <strong>Konfigurację</strong>, a na końcu zapisz.
    Globalne ustawienia są opcjonalne — służą do tokenów i domyślnych wartości.
  </div>

  <section id="overview" data-section class="card mb-4">
    <div class="card-body">
      <div class="d-flex justify-content-between align-items-center mb-3">
        <div><h2 class="h5 card-title mb-0">Podsumowanie</h2><div class="small text-body-secondary">Statystyki bota i bazy.</div></div>
        <button id="refreshOverview" class="btn btn-sm btn-outline-secondary" type="button">Odśwież</button>
      </div>
      <div id="overviewStats" class="row row-cols-2 row-cols-md-4 g-3" aria-live="polite"></div>
      <div id="overviewStatus" class="form-text" role="status"></div>
    </div>
  </section>

  <section id="guilds" data-section class="card mb-4">
    <div class="card-body">
      <h2 class="h5 card-title">Serwery</h2>
      <p class="small text-body-secondary">Wybierz serwer, którym chcesz zarządzać.</p>
      <input id="guildFilter" class="form-control mb-3" placeholder="Filtruj serwery…" aria-label="Filtruj serwery" />
      <div id="guildList" class="list-group mb-3" aria-live="polite"></div>
      <div id="guildsStatus" class="form-text" role="status"></div>
      <form id="guildLoadForm" class="row g-2 mt-2">
        <div class="col-12 col-sm">
          <label class="visually-hidden" for="newGuild">ID serwera</label>
          <input id="newGuild" class="form-control" placeholder="ID serwera (17–20 cyfr)" />
        </div>
        <div class="col-12 col-sm-auto d-grid">
          <button class="btn btn-secondary" type="submit">Wczytaj serwer</button>
        </div>
      </form>
    </div>
  </section>

  <div class="row g-4">
    <div class="col-lg-6">
      <section id="config" data-section class="card h-100">
        <div class="card-body">
          <h2 class="h5 card-title">Konfiguracja</h2>
          <p class="small text-body-secondary">Ustawienia dla wybranego serwera.</p>
          <form id="configForm">
            <fieldset id="configFields" class="row g-3" disabled>
              <div class="col-md-6">
                <label class="form-label" for="validation_period_days">Okres walidacji (dni)</label>
                <input class="form-control" id="validation_period_days" name="validation_period_days" type="number" min="0" max="365" />
                <div class="form-text">Ile dni trwa walidacja zaproszenia. 0 = natychmiastowa walidacja.</div>
              </div>
              <div class="col-md-6">
                <label class="form-label" for="welcome_channel_id">ID kanału powitań</label>
                <input class="form-control" id="welcome_channel_id" name="welcome_channel_id" />
                <div class="form-text">Kanał, na który bot wyśle powitanie.</div>
              </div>
              <div class="col-12">
                <label class="form-label" for="welcome_template">Szablon powitania</label>
                <textarea class="form-control" id="welcome_template" name="welcome_template" rows="3"></textarea>
                <div class="form-text">Miejsca: {user}, {inviter}, {count}.</div>
              </div>
              <div class="col-md-4">
                <label class="form-label" for="locale">Język</label>
                <select class="form-select" id="locale" name="locale" aria-describedby="localeHelp">
                  <option value="en">en</option>
                  <option value="pl">pl</option>
                  <option value="custom">custom</option>
                </select>
                <div id="localeHelp" class="form-text">Język bota na tym serwerze.</div>
              </div>
              <div class="col-md-4">
                <label class="form-label" for="anti_cheat_window_days">Okno anty-cheat (dni)</label>
                <input class="form-control" id="anti_cheat_window_days" name="anti_cheat_window_days" type="number" min="0" max="365" />
                <div class="form-text">Okno wykrywania fałszywych zaproszeń. 0 = wyłączony.</div>
              </div>
              <div class="col-md-4">
                <label class="form-label" for="min_account_age_days">Min. wiek konta (dni)</label>
                <input class="form-control" id="min_account_age_days" name="min_account_age_days" type="number" min="0" max="365" />
                <div class="form-text">0 = wyłączone.</div>
              </div>
              <div class="col-md-6">
                <label class="form-label" for="log_channel_id">ID kanału logów</label>
                <input class="form-control" id="log_channel_id" name="log_channel_id" />
                <div class="form-text">Kanał logów dołączeń i opuszczeń.</div>
              </div>
              <div class="col-md-6">
                <label class="form-label" for="ranking_channel_id">ID kanału rankingu</label>
                <input class="form-control" id="ranking_channel_id" name="ranking_channel_id" />
                <div class="form-text">Bot utworzy tam ranking i będzie go odświeżał co 10 min.</div>
              </div>
              <div class="col-12 d-flex gap-2">
                <button type="submit" class="btn btn-primary" id="saveConfig">Zapisz</button>
                <button type="button" id="resetBtn" class="btn btn-outline-danger">Resetuj konfigurację</button>
              </div>
            </fieldset>
          </form>
          <div id="configStatus" class="form-text" role="status"></div>
        </div>
      </section>
    </div>

    <div class="col-lg-6">
      <section id="settings" data-section class="card h-100">
        <div class="card-body">
          <h2 class="h5 card-title">Ustawienia globalne</h2>
          <p class="small text-body-secondary">Tokeny i domyślne wartości bota.</p>
          <div id="settingsList" class="table-responsive mb-3"></div>
          <form id="settingForm" class="row g-2">
            <div class="col-12 col-sm-5">
              <label class="form-label small" for="settingKey">Klucz ustawienia</label>
              <select id="settingKey" class="form-select" aria-describedby="settingHint">
                <option value="">— wybierz ustawienie —</option>
                ${settingOptions}
              </select>
            </div>
            <div class="col-12 col-sm-5">
              <label class="form-label small" for="settingValue">Wartość</label>
              <input id="settingValue" class="form-control" placeholder="wartość" autocomplete="off" aria-describedby="settingHint" />
            </div>
            <div class="col-12 col-sm-2 d-grid align-self-end">
              <button class="btn btn-primary" type="submit">Zapisz</button>
            </div>
            <div class="col-12">
              <div id="settingHint" class="form-text" aria-live="polite">Wybierz klucz. Wymagane do startu bota: DISCORD_TOKEN i CLIENT_ID.</div>
            </div>
          </form>
          <div id="settingsStatus" class="form-text" role="status"></div>
        </div>
      </section>
    </div>
  </div>

  <section id="guild-data" data-section class="card mt-4">
    <div class="card-body">
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
        <div><h2 class="h5 card-title mb-0">Dane serwera</h2><div class="small text-body-secondary">Rankingi, zaproszenia i historia.</div></div>
        <div class="d-flex gap-2">
          <a id="exportLeaderboard" class="btn btn-sm btn-outline-secondary" href="#">CSV leaderboard</a>
          <a id="exportJoins" class="btn btn-sm btn-outline-secondary" href="#">CSV joins</a>
          <button id="refreshGuildData" class="btn btn-sm btn-outline-secondary" type="button" disabled>Odśwież</button>
        </div>
      </div>
      <div id="guildDataStatus" class="form-text" role="status">Wybierz serwer.</div>
      <div id="guildData" class="d-grid gap-3"></div>
    </div>
  </section>

  <section id="manage" data-section class="card mt-4">
    <div class="card-body">
      <h2 class="h5 card-title">Zarządzanie serwerem</h2>
      <p class="small text-body-secondary">Etykiety, role i bonusowe zaproszenia.</p>
      <div class="row g-4">
        <div class="col-md-4">
          <h3 class="h6">Etykieta zaproszenia</h3>
          <form id="labelForm" class="d-grid gap-2">
            <fieldset id="labelFields" class="d-grid gap-2" disabled>
            <label class="visually-hidden" for="labelCode">Kod zaproszenia</label>
            <input id="labelCode" class="form-control form-control-sm" placeholder="kod zaproszenia" />
            <label class="visually-hidden" for="labelText">Etykieta</label>
            <input id="labelText" class="form-control form-control-sm" placeholder="etykieta (1–50)" maxlength="50" />
            <label class="visually-hidden" for="labelRole">ID roli automatycznej</label>
            <input id="labelRole" class="form-control form-control-sm" placeholder="ID roli automatycznej (opcjonalnie)" />
            <div class="d-flex gap-2">
              <button class="btn btn-sm btn-primary" type="submit" id="labelSave">Save label</button>
              <button id="labelDelete" class="btn btn-sm btn-outline-danger" type="button">Delete</button>
            </div>
            </fieldset>
          </form>
          <div id="labelStatus" class="form-text" role="status"></div>
        </div>
        <div class="col-md-4">
          <h3 class="h6">Nagroda za rolę</h3>
          <form id="rewardForm" class="d-grid gap-2">
            <fieldset id="rewardFields" class="d-grid gap-2" disabled>
            <label class="visually-hidden" for="rewardThreshold">Próg</label>
            <input id="rewardThreshold" class="form-control form-control-sm" type="number" min="1" max="1000000" placeholder="próg" />
            <label class="visually-hidden" for="rewardRole">ID roli</label>
            <input id="rewardRole" class="form-control form-control-sm" placeholder="ID roli" />
            <div class="d-flex gap-2">
              <button class="btn btn-sm btn-primary" type="submit" id="rewardSave">Add reward</button>
              <button id="rewardDelete" class="btn btn-sm btn-outline-danger" type="button">Delete</button>
            </div>
            </fieldset>
          </form>
          <div id="rewardStatus" class="form-text" role="status"></div>
        </div>
        <div class="col-md-4">
          <h3 class="h6">Bonusowe zaproszenia</h3>
          <form id="bonusForm" class="d-grid gap-2">
            <fieldset id="bonusFields" class="d-grid gap-2" disabled>
            <label class="visually-hidden" for="bonusUser">ID użytkownika</label>
            <input id="bonusUser" class="form-control form-control-sm" placeholder="ID użytkownika" />
            <div id="bonusPreview" class="form-text">Wybierz serwer i wpisz ID użytkownika.</div>
            <label class="visually-hidden" for="bonusDelta">Zmiana</label>
            <input id="bonusDelta" class="form-control form-control-sm" type="number" min="-10000" max="10000" placeholder="zmiana (≠0)" />
            <button class="btn btn-sm btn-primary" type="submit" id="bonusSave">Zmień bonus</button>
            </fieldset>
          </form>
          <div id="bonusStatus" class="form-text" role="status"></div>
        </div>
      </div>
      <p class="form-text mt-3 mb-0">Eksport domyślnie 200 wierszy (max 1000 leaderboard / 5000 joins). Limit zmienisz w API.</p>
    </div>
  </section>
  <section id="events" data-section class="card mt-4">
    <div class="card-body">
      <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
        <div>
          <div><h2 class="h5 card-title mb-0">Eventy</h2><div class="small text-body-secondary">Konkursy, progi i serie miesięczne.</div></div>
          <div id="eventsGuild" class="small text-body-secondary">Wybierz serwer.</div>
        </div>
        <div class="d-flex gap-2">
          <button id="eventsRefresh" class="btn btn-sm btn-outline-secondary" type="button" disabled>Odśwież</button>
          <button id="eventNew" class="btn btn-sm btn-primary" type="button" disabled>Nowy event</button>
        </div>
      </div>
      <div id="eventsStatus" class="form-text mb-2" role="status" aria-live="polite"></div>
      <div class="row g-2 mb-3">
        <div class="col-12 col-md-4">
          <input id="eventSearch" class="form-control form-control-sm" type="search" placeholder="Szukaj eventu" aria-label="Szukaj eventu" />
        </div>
        <div class="col-6 col-md-2">
          <select id="eventStatusFilter" class="form-select form-select-sm" aria-label="Filtr statusu">
            <option value="">Wszystkie statusy</option>
            <option value="scheduled">Zaplanowane</option>
            <option value="active">Aktywne</option>
            <option value="ended">Zakończone</option>
            <option value="cancelled">Anulowane</option>
          </select>
        </div>
        <div class="col-6 col-md-2">
          <select id="eventTypeFilter" class="form-select form-select-sm" aria-label="Filtr typu">
            <option value="">Wszystkie typy</option>
            <option value="contest">Konkurs</option>
            <option value="milestone">Kamień milowy</option>
            <option value="custom">Własny</option>
          </select>
        </div>
      </div>
      <details class="border rounded p-3 mb-3">
        <summary class="fw-semibold">Seria miesięczna (automatyczna)</summary>
        <form id="seriesForm" class="row g-2 mt-2">
          <div class="col-md-4"><label class="form-label small" for="seriesName">Nazwa</label><input id="seriesName" class="form-control form-control-sm" required maxlength="100" /></div>
          <div class="col-md-3"><label class="form-label small" for="seriesType">Typ</label><select id="seriesType" class="form-select form-select-sm"><option value="contest">Konkurs</option><option value="milestone">Kamień milowy</option><option value="custom">Własny</option></select></div>
          <div class="col-md-2"><label class="form-label small" for="seriesDay">Dzień miesiąca</label><input id="seriesDay" class="form-control form-control-sm" type="number" min="1" max="28" value="1" /></div>
          <div class="col-md-3"><label class="form-label small" for="seriesDuration">Długość (dni)</label><input id="seriesDuration" class="form-control form-control-sm" type="number" min="1" max="365" value="7" /></div>
          <div class="col-md-3"><label class="form-label small" for="seriesTopN">Top N (konkurs)</label><input id="seriesTopN" class="form-control form-control-sm" type="number" min="1" max="100" value="3" /></div>
          <div class="col-md-3"><label class="form-label small" for="seriesThreshold">Próg (milestone)</label><input id="seriesThreshold" class="form-control form-control-sm" type="number" min="1" max="1000000" value="3" /></div>
          <div class="col-md-3"><label class="form-label small" for="seriesRole">ID roli</label><input id="seriesRole" class="form-control form-control-sm" placeholder="opcjonalnie" /></div>
          <div class="col-md-3"><label class="form-label small" for="seriesBonus">Bonus</label><input id="seriesBonus" class="form-control form-control-sm" type="number" min="0" max="10000" value="0" /></div>
          <div class="col-md-4"><label class="form-label small" for="seriesChannel">ID kanału ogłoszeń</label><input id="seriesChannel" class="form-control form-control-sm" placeholder="opcjonalnie" /></div>
          <div class="col-md-2 d-grid align-self-end"><button class="btn btn-sm btn-primary" type="submit">Utwórz serię</button></div>
        </form>
        <div id="seriesStatus" class="form-text" role="status"></div>
        <div id="seriesList" class="mt-3" aria-live="polite"></div>
      </details>
      <div id="eventsList" aria-live="polite"></div>
      <div id="eventDetail" class="mt-4" hidden></div>
    </div>
  </section>

    </div>
  </div>

  <div class="modal fade" id="eventDialog" tabindex="-1" aria-labelledby="eventDialogTitle" aria-hidden="true">
    <div class="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
      <div class="modal-content">
        <form id="eventForm" novalidate>
          <div class="modal-header">
            <h2 id="eventDialogTitle" class="h5 mb-0">Nowy event</h2>
            <button id="eventDialogClose" class="btn-close" type="button" data-bs-dismiss="modal" aria-label="Zamknij"></button>
          </div>
          <div class="modal-body">
            <div id="eventFormStatus" class="form-text mb-2" role="status" aria-live="polite"></div>
            <div id="eventFields"></div>
          </div>
          <div class="modal-footer">
            <button id="eventCancel" class="btn btn-outline-secondary" type="button" data-bs-dismiss="modal">Anuluj</button>
            <button id="eventSave" class="btn btn-primary" type="submit">Utwórz event</button>
          </div>
        </form>
      </div>
    </div>
  </div>
</main>
<div id="toastContainer" class="toast-container position-fixed bottom-0 end-0 p-3"></div>
<script>
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function showToast(message, type) {
  const container = document.getElementById('toastContainer');
  if (!container || !window.bootstrap) return;
  const toastEl = el('div', 'toast align-items-center border-0 text-bg-' + (type || 'success'));
  toastEl.setAttribute('role', 'alert');
  const body = el('div', 'd-flex');
  const text = el('div', 'toast-body', message);
  const close = el('button', 'btn-close btn-close-white me-2 m-auto');
  close.type = 'button'; close.setAttribute('data-bs-dismiss', 'toast'); close.setAttribute('aria-label', 'Zamknij');
  body.append(text, close); toastEl.appendChild(body); container.appendChild(toastEl);
  const toast = bootstrap.Toast.getOrCreateInstance(toastEl, { delay: 4000 });
  toast.show();
  toastEl.addEventListener('hidden.bs.toast', () => toastEl.remove());
}
const themeRoot = document.documentElement;
const savedTheme = localStorage.getItem('adminTheme');
if (savedTheme) themeRoot.setAttribute('data-bs-theme', savedTheme);
function syncThemeButton() {
  const dark = themeRoot.getAttribute('data-bs-theme') !== 'light';
  const button = document.getElementById('themeToggle');
  if (button) button.textContent = dark ? '☀' : '🌙';
}
document.getElementById('themeToggle').onclick = () => {
  const next = themeRoot.getAttribute('data-bs-theme') === 'light' ? 'dark' : 'light';
  themeRoot.setAttribute('data-bs-theme', next);
  localStorage.setItem('adminTheme', next);
  syncThemeButton();
};
syncThemeButton();
function setStatus(id, message, isError) {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = message || '';
  node.className = 'form-text' + (isError ? ' text-danger' : '');
}
async function api(path, options) {
  const res = await fetch(path, options || {});
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('json')
    ? await res.json().catch(() => ({ error: 'Invalid server response' }))
    : { error: (await res.text()).slice(0, 200) || 'Request failed' };
  if (res.status === 401) {
    window.location.assign('/login');
    throw new Error('Session expired. Log in again.');
  }
  if (!res.ok) {
    const err = new Error(data.message || data.error || 'Request failed');
    err.data = data;
    throw err;
  }
  return data;
}
function issuesText(data) {
  if (!data) return 'Validation failed';
  if (data.message) return data.message;
  if (!data.issues) return data.error || 'Validation failed';
  return data.issues.map((i) => (i.path && i.path.length ? i.path.join('.') + ': ' : '') + i.message).join('; ');
}
function formatTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}
function statCard(label, value) {
  const col = el('div', 'col');
  const card = el('div', 'card h-100');
  const body = el('div', 'card-body');
  body.appendChild(el('div', 'fs-4 fw-semibold', value));
  body.appendChild(el('div', 'text-body-secondary small', label));
  card.appendChild(body); col.appendChild(card); return col;
}
function tableCard(title, headers, rows) {
  const card = el('div', 'card');
  const body = el('div', 'card-body');
  body.appendChild(el('h3', 'h6 card-title', title));
  if (!rows.length) {
    body.appendChild(el('p', 'text-body-secondary mb-0', 'Brak danych.'));
  } else {
    const wrap = el('div', 'table-responsive');
    const table = el('table', 'table table-sm table-striped table-hover align-middle mb-0');
    const thead = el('thead'); const tr = el('tr');
    headers.forEach((h) => tr.appendChild(el('th', '', h)));
    thead.appendChild(tr); table.appendChild(thead);
    const tbody = el('tbody');
    rows.forEach((row) => {
      const tr = el('tr');
      row.forEach((cell) => {
        const td = el('td');
        if (cell instanceof Node) td.appendChild(cell); else td.textContent = cell == null ? '—' : String(cell);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody); wrap.appendChild(table); body.appendChild(wrap);
  }
  card.appendChild(body); return card;
}
let selectedGuild = null;
let loadedConfig = {};
let allGuilds = [];
let selectionSeq = 0;
function renderGuildList() {
  const container = document.getElementById('guildList');
  clear(container);
  const filter = (document.getElementById('guildFilter').value || '').trim();
  const guilds = allGuilds.filter((g) => !filter || g.includes(filter));
  if (!guilds.length) {
    container.appendChild(el('div', 'list-group-item text-body-secondary', allGuilds.length ? 'Brak wyników filtra.' : 'Brak serwerów. Wpisz ID serwera poniżej.'));
    toggleManage(selectedGuild !== null);
    refreshExports();
    return;
  }
  guilds.forEach((g) => {
    const btn = el('button', 'list-group-item list-group-item-action guild-item d-flex justify-content-between align-items-center');
    btn.type = 'button';
    if (g === selectedGuild) { btn.classList.add('active'); btn.setAttribute('aria-current', 'true'); }
    btn.appendChild(el('span', '', g));
    btn.appendChild(el('span', 'badge text-bg-secondary', g === selectedGuild ? 'aktywny' : 'wybierz'));
    btn.onclick = () => loadConfig(g);
    container.appendChild(btn);
  });
  toggleManage(selectedGuild !== null);
  refreshExports();
}
function toggleManage(enabled) {
  for (const id of ['labelFields', 'rewardFields', 'bonusFields']) {
    const fs = document.getElementById(id);
    if (fs) fs.disabled = !enabled;
  }
}
async function loadGuilds() {
  setStatus('guildsStatus', 'Wczytywanie serwerów…');
  try {
    const data = await api('/api/guilds');
    allGuilds = data.guilds || [];
    renderGuildList();
    setStatus('guildsStatus', '');
    if (!selectedGuild && allGuilds.length === 1 && allGuilds[0]) loadConfig(allGuilds[0]);
  } catch (err) { setStatus('guildsStatus', err.message, true); }
}
function fillConfig(cfg) {
  const form = document.getElementById('configForm');
  for (const key of ['validation_period_days','welcome_channel_id','welcome_template','locale','anti_cheat_window_days','min_account_age_days','log_channel_id','ranking_channel_id']) {
    const input = form.elements.namedItem(key);
    if (input) input.value = cfg[key] === null || cfg[key] === undefined ? '' : cfg[key];
  }
}
async function loadConfig(guildId) {
  const seq = ++selectionSeq;
  setStatus('configStatus', 'Wczytywanie ' + guildId + '…');
  document.getElementById('configFields').disabled = true;
  try {
    const data = await api('/api/guilds/' + encodeURIComponent(guildId));
    if (seq !== selectionSeq) return;
    selectedGuild = guildId;
    document.getElementById('currentGuildBannerValue').textContent = guildId;
    document.getElementById('currentGuildBannerHint').textContent = 'aktywny serwer';
    loadedConfig = data.config || {};
    fillConfig(loadedConfig);
    document.getElementById('configFields').disabled = false;
    document.getElementById('refreshGuildData').disabled = false;
    toggleManage(true);
    renderGuildList();
    setStatus('configStatus', 'Wczytano ' + guildId);
    loadGuildData(guildId, seq);
    loadEvents(guildId);
    loadSeries(guildId);
  } catch (err) {
    if (seq !== selectionSeq) return;
    if (selectedGuild) document.getElementById('configFields').disabled = false;
    setStatus('configStatus', err.message, true);
  }
}
function renderGuildData(data) {
  const container = document.getElementById('guildData');
  clear(container);
  const counts = data.overview.counts || {};
  const stats = el('div', 'row row-cols-2 row-cols-md-4 g-3');
  [['Zaproszenia','invites'],['Śledzone dołączenia','trackedJoins'],['Historia dołączeń','joinHistory'],['Etykiety','labels'],['Nagrody za role','roleRewards'],['Bonusowe zaproszenia','bonusInvites']].forEach(([label,key]) => {
    if (counts[key] !== undefined) stats.appendChild(statCard(label, counts[key]));
  });
  container.appendChild(stats);
  const statuses = (data.overview.statuses || []).map((s) => s.status + ': ' + s.c);
  if (statuses.length) container.appendChild(el('div', 'text-body-secondary small', statuses.join(' · ')));
  container.appendChild(tableCard('Najwięcej zaproszeń', ['Użytkownik', 'Kod', 'Dołączenia', 'Zatwierdzone', 'Bonus'],
    (data.invites.inviters || []).map((r) => [userCell(r.userId, r.displayName), r.inviteCode, r.joins, r.validated, r.bonus])));
  container.appendChild(tableCard('Ostatnie dołączenia', ['Dołączył', 'Zaproszony', 'Zapraszający', 'Kod', 'Status', 'Zatwierdzono', 'Opuścił'],
    (data.joins.joins || []).map((r) => [formatTime(r.joinTimestamp), userCell(r.inviteeId, r.inviteeName), userCell(r.inviterId, r.inviterName), r.inviteCodeUsed, r.status, formatTime(r.validationTimestamp), formatTime(r.leaveTimestamp)])));
  container.appendChild(tableCard('Etykiety zaproszeń', ['Kod', 'Etykieta', 'Rola automatyczna', 'Zaktualizowano'],
    (data.labels.labels || []).map((r) => [r.inviteCode, r.label, r.autoRoleId || '—', formatTime(r.updatedAt)])));
  container.appendChild(tableCard('Nagrody za role', ['Próg', 'ID roli', 'Utworzono'],
    (data.rewards.roleRewards || []).map((r) => [r.threshold, r.roleId, formatTime(r.createdAt)])));
  const details = el('details');
  details.appendChild(el('summary', 'text-body-secondary', 'Surowe JSON'));
  const pre = el('pre', 'json mt-2 mb-0', JSON.stringify(data, null, 2));
  details.appendChild(pre); container.appendChild(details);
}
async function loadGuildData(guildId, seq) {
  setStatus('guildDataStatus', 'Wczytywanie danych serwera…');
  const base = '/api/guilds/' + encodeURIComponent(guildId);
  try {
    const [overview, invites, joins, labels, rewards] = await Promise.all([
      api(base + '/overview'),
      api(base + '/invites?limit=25'),
      api(base + '/joins?limit=25'),
      api(base + '/labels'),
      api(base + '/role-rewards'),
    ]);
    if (seq !== selectionSeq) return;
    renderGuildData({ overview, invites, joins, labels, rewards });
    setStatus('guildDataStatus', '');
  } catch (err) {
    if (seq !== selectionSeq) return;
    setStatus('guildDataStatus', err.message, true);
  }
}
function renderOverview(data) {
  const container = document.getElementById('overviewStats');
  clear(container);
  const counts = data.counts || {};
  const labels = { guilds:'Serwery', invites:'Zaproszenia', trackedJoins:'Śledzone dołączenia', joinHistory:'Historia dołączeń', labels:'Etykiety', roleRewards:'Nagrody za role', bonusInvites:'Bonusowe zaproszenia', settings:'Ustawienia' };
  Object.keys(labels).forEach((key) => { if (counts[key] !== undefined) container.appendChild(statCard(labels[key], counts[key])); });
}
async function loadOverview() {
  setStatus('overviewStatus', 'Loading overview…');
  try { const data = await api('/api/overview'); renderOverview(data); setStatus('overviewStatus', ''); }
  catch (err) { setStatus('overviewStatus', err.message, true); }
}
function renderSettings(settings) {
  const container = document.getElementById('settingsList');
  clear(container);
  if (!settings.length) {
    container.appendChild(el('p', 'text-body-secondary mb-0', 'Brak nadpisań w bazie. Używane są wartości z .env.'));
    return;
  }
  const table = el('table', 'table table-sm table-striped table-hover align-middle mb-0');
  table.setAttribute('aria-label', 'Database setting overrides');
  const thead = el('thead'); const tr = el('tr');
  ['Klucz','Wartość','Zaktualizowano','Akcje'].forEach((h) => {
    const th = el('th', '', h);
    th.scope = 'col';
    tr.appendChild(th);
  });
  thead.appendChild(tr); table.appendChild(thead);
  const tbody = el('tbody');
  settings.forEach((s) => {
    const row = el('tr');
    const keyCell = el('td', 'font-monospace text-nowrap', s.key);
    keyCell.title = s.key;
    row.appendChild(keyCell);
    const valueCell = el('td', 'text-break', s.value);
    if (s.secret) {
      const badge = el('span', 'badge text-bg-secondary ms-2', 'ukryte');
      badge.title = 'Wartość jest ustawiona i ukryta';
      valueCell.appendChild(badge);
    }
    row.appendChild(valueCell);
    row.appendChild(el('td', 'text-body-secondary small text-nowrap', formatTime(s.updatedAt)));
    const action = el('td', 'text-end');
    const btn = el('button', 'btn btn-sm btn-outline-danger', 'Wyczyść nadpisanie');
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Wyczyść nadpisanie ' + s.key);
    btn.onclick = async () => {
      if (!confirm('Wyczyść nadpisanie for ' + s.key + '? It will fall back to .env/default after restart.')) return;
      try { await api('/api/settings/' + encodeURIComponent(s.key), { method: 'DELETE' }); loadSettings(); }
      catch (err) { setStatus('settingsStatus', err.message, true); }
    };
    action.appendChild(btn); row.appendChild(action); tbody.appendChild(row);
  });
  table.appendChild(tbody); container.appendChild(table);
}
async function loadSettings() {
  setStatus('settingsStatus', 'Loading settings…');
  try { const data = await api('/api/settings'); renderSettings(data.settings || []); setStatus('settingsStatus', ''); }
  catch (err) { setStatus('settingsStatus', err.message, true); }
}
function updateSettingInput() {
  const select = document.getElementById('settingKey');
  const key = select.value;
  const opt = select.selectedOptions[0];
  const hint = document.getElementById('settingHint');
  const value = document.getElementById('settingValue');
  hint.textContent = opt?.dataset.hint || (key ? '' : 'Wybierz klucz. Wymagane do startu bota: DISCORD_TOKEN i CLIENT_ID.');
  const type = opt?.dataset.type || 'text';
  value.value = '';
  value.type = type;
  value.inputMode = type === 'number' ? 'numeric' : 'text';
  value.required = Boolean(opt?.dataset.required);
  value.placeholder = key === 'DISCORD_TOKEN' ? 'wklej token bota' : key === 'CLIENT_ID' ? 'Application ID' : 'wartość';
}
document.getElementById('settingKey').onchange = updateSettingInput;
document.getElementById('settingForm').onsubmit = async (e) => {
  e.preventDefault();
  const key = document.getElementById('settingKey').value.trim();
  const value = document.getElementById('settingValue').value.trim();
  if (!key) { setStatus('settingsStatus', 'Wybierz setting key z listy.', true); return; }
  if (!value) { setStatus('settingsStatus', 'Wartość nie może być pusta.', true); return; }
  try {
    await api('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, value }) });
    document.getElementById('settingKey').value = '';
    updateSettingInput();
    await loadSettings();
    setStatus('settingsStatus', 'Saved ' + key + ' (zastosuje się po restarcie bota)');
    showToast('Zapisano ' + key + ' (zastosuje się po restarcie bota)');
  } catch (err) { setStatus('settingsStatus', issuesText(err.data) || err.message, true); }
};
document.getElementById('configForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!selectedGuild) { setStatus('configStatus', 'Najpierw wybierz serwer', true); return; }
  const form = e.target;
  const payload = {};
  for (const key of ['validation_period_days','welcome_channel_id','welcome_template','locale','anti_cheat_window_days','min_account_age_days','log_channel_id','ranking_channel_id']) {
    const v = form.elements.namedItem(key).value;
    const original = loadedConfig[key] === null || loadedConfig[key] === undefined ? '' : loadedConfig[key];
    if (String(original) !== String(v)) payload[key] = v === '' ? null : v;
  }
  const btn = document.getElementById('saveConfig');
  btn.disabled = true;
  try {
    const data = await api('/api/guilds/' + encodeURIComponent(selectedGuild), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    loadedConfig = data.config || loadedConfig;
    fillConfig(loadedConfig);
    setStatus('configStatus', 'Zapisano.' + (data.rankingWarning ? ' ' + data.rankingWarning : ''));
    showToast(data.rankingWarning ? 'Zapisano konfigurację — ' + data.rankingWarning : 'Zapisano konfigurację');
  } catch (err) { setStatus('configStatus', issuesText(err.data) || err.message, true); }
  finally { btn.disabled = false; }
};
document.getElementById('resetBtn').onclick = async () => {
  if (!selectedGuild) return;
  if (!confirm('Resetuj konfigurację to defaults?')) return;
  try {
    await api('/api/guilds/' + encodeURIComponent(selectedGuild), { method: 'DELETE' });
    loadedConfig = {};
    setStatus('configStatus', 'Zresetowano');
    loadConfig(selectedGuild);
  } catch (err) { setStatus('configStatus', err.message, true); }
};
document.getElementById('refreshOverview').onclick = loadOverview;
document.getElementById('refreshGuildData').onclick = () => { if (selectedGuild) loadConfig(selectedGuild); };
document.getElementById('guildFilter').oninput = renderGuildList;
document.getElementById('guildLoadForm').onsubmit = (e) => {
  e.preventDefault();
  const id = document.getElementById('newGuild').value.trim();
  if (id) loadConfig(id);
};
function guildBase() { return selectedGuild ? '/api/guilds/' + encodeURIComponent(selectedGuild) : null; }
function refreshExports() {
  const base = guildBase();
  for (const id of ['exportLeaderboard', 'exportJoins']) {
    const link = document.getElementById(id);
    if (!link) continue;
    if (base) {
      link.href = base + '/export?type=' + (id === 'exportLeaderboard' ? 'leaderboard&limit=200' : 'joins&limit=200');
      link.removeAttribute('aria-disabled');
      link.classList.remove('disabled');
      link.tabIndex = 0;
    } else {
      link.href = '#';
      link.setAttribute('aria-disabled', 'true');
      link.classList.add('disabled');
      link.tabIndex = -1;
    }
  }
}
function setBusy(id, busy, label) {
  const btn = document.getElementById(id);
  if (btn) { btn.disabled = busy; if (label) btn.textContent = busy ? 'Zapisywanie…' : label; }
}
document.getElementById('labelForm').onsubmit = async (e) => {
  e.preventDefault();
  const base = guildBase();
  if (!base) { setStatus('labelStatus', 'Najpierw wybierz serwer', true); return; }
  setBusy('labelSave', true);
  setStatus('labelStatus', 'Zapisywanie…');
  try {
    await api(base + '/labels', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inviteCode: document.getElementById('labelCode').value.trim(), label: document.getElementById('labelText').value.trim(), autoRoleId: document.getElementById('labelRole').value.trim() || null }) });
    setStatus('labelStatus', 'Zapisano');
    loadConfig(selectedGuild);
  } catch (err) { setStatus('labelStatus', issuesText(err.data) || err.message, true); }
  finally { setBusy('labelSave', false, 'Save label'); }
};
document.getElementById('labelDelete').onclick = async () => {
  const base = guildBase();
  const code = document.getElementById('labelCode').value.trim();
  if (!base || !code) return;
  if (!confirm('Delete label ' + code + '?')) return;
  try { await api(base + '/labels/' + encodeURIComponent(code), { method: 'DELETE' }); setStatus('labelStatus', 'Deleted'); loadConfig(selectedGuild); }
  catch (err) { setStatus('labelStatus', err.message, true); }
};
document.getElementById('rewardForm').onsubmit = async (e) => {
  e.preventDefault();
  const base = guildBase();
  if (!base) { setStatus('rewardStatus', 'Najpierw wybierz serwer', true); return; }
  setBusy('rewardSave', true);
  setStatus('rewardStatus', 'Zapisywanie…');
  try {
    await api(base + '/role-rewards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threshold: Number(document.getElementById('rewardThreshold').value), roleId: document.getElementById('rewardRole').value.trim() }) });
    setStatus('rewardStatus', 'Zapisano');
    loadConfig(selectedGuild);
  } catch (err) { setStatus('rewardStatus', issuesText(err.data) || err.message, true); }
  finally { setBusy('rewardSave', false, 'Add reward'); }
};
document.getElementById('rewardDelete').onclick = async () => {
  const base = guildBase();
  const threshold = document.getElementById('rewardThreshold').value.trim();
  if (!base || !threshold) return;
  if (!confirm('Delete reward ' + threshold + '?')) return;
  try { await api(base + '/role-rewards/' + encodeURIComponent(threshold), { method: 'DELETE' }); setStatus('rewardStatus', 'Deleted'); loadConfig(selectedGuild); }
  catch (err) { setStatus('rewardStatus', err.message, true); }
};
document.getElementById('bonusForm').onsubmit = async (e) => {
  e.preventDefault();
  const base = guildBase();
  if (!base) { setStatus('bonusStatus', 'Najpierw wybierz serwer', true); return; }
  setBusy('bonusSave', true);
  setStatus('bonusStatus', 'Zapisywanie…');
  try {
    const data = await api(base + '/bonus', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: document.getElementById('bonusUser').value.trim(), delta: Number(document.getElementById('bonusDelta').value) }) });
    setStatus('bonusStatus', data.total < 0 ? 'Suma: ' + data.total + ' (hidden from leaderboard ≤0)' : 'Suma: ' + data.total);
    loadConfig(selectedGuild);
  } catch (err) { setStatus('bonusStatus', issuesText(err.data) || err.message, true); }
  finally { setBusy('bonusSave', false, 'Zmień bonus'); }
};
document.getElementById('bonusUser').onchange = async () => {
  const base = guildBase();
  const userId = document.getElementById('bonusUser').value.trim();
  if (!base || !/^\\d{17,20}$/.test(userId)) return;
  try {
    const data = await api(base + '/bonus/' + encodeURIComponent(userId));
    document.getElementById('bonusPreview').textContent = 'Obecnie: bonus ' + data.bonus + ', zatwierdzone ' + data.validated + ', suma ' + data.total;
  } catch { document.getElementById('bonusPreview').textContent = 'No record yet.'; }
};
const EVENT_TYPES = { contest: 'Konkurs', milestone: 'Kamień milowy', custom: 'Własny' };
const EVENT_STATUS = {
  scheduled: ['Zaplanowany', 'text-bg-secondary'],
  active: ['Aktywny', 'text-bg-success'],
  ended: ['Zakończony', 'text-bg-dark'],
  cancelled: ['Anulowany', 'text-bg-warning'],
};
const AWARD_STATUS = {
  pending: ['Oczekuje', 'text-bg-secondary'],
  granted: ['Przyznano', 'text-bg-success'],
  failed: ['Błąd', 'text-bg-danger'],
  revoked: ['Cofnięto', 'text-bg-warning'],
};
const SNOWFLAKE = /^\\d{17,20}$/;
let eventsCache = new Map();
let eventsSeq = 0;
let selectedEventId = null;
let editingEventId = null;

function eventBadge(map, value) {
  const pair = map[value] || [value || '—', 'text-bg-light'];
  return el('span', 'badge ' + pair[1], pair[0]);
}
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}
function fromLocalInput(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function eventRule(ev) {
  if (ev.type === 'contest') return 'Top ' + (ev.topN == null ? '—' : ev.topN);
  if (ev.type === 'milestone') return '≥ ' + (ev.threshold == null ? '—' : ev.threshold);
  return 'Ręcznie';
}
function eventReward(ev) {
  const parts = [];
  if (ev.rewardRoleId) parts.push('rola ' + ev.rewardRoleId);
  if (ev.rewardBonusInvites) parts.push('+' + ev.rewardBonusInvites + ' bonus');
  return parts.join(' + ') || '—';
}
function userCell(userId, displayName) {
  const box = el('div');
  if (displayName) box.appendChild(el('div', 'fw-semibold', displayName));
  box.appendChild(el('div', 'small text-body-secondary font-monospace', userId));
  return box;
}
function eventTable(headers, rows) {
  const wrap = el('div', 'table-responsive');
  const table = el('table', 'table table-sm table-striped table-hover align-middle mb-0');
  const thead = el('thead'); const tr = el('tr');
  headers.forEach((h) => { const th = el('th', '', h); th.scope = 'col'; tr.appendChild(th); });
  thead.appendChild(tr); table.appendChild(thead);
  const tbody = el('tbody');
  rows.forEach((cells) => {
    const row = el('tr');
    cells.forEach((cell) => {
      const td = el('td');
      if (cell instanceof Node) td.appendChild(cell); else td.textContent = cell == null ? '—' : String(cell);
      row.appendChild(td);
    });
    tbody.appendChild(row);
  });
  table.appendChild(tbody); wrap.appendChild(table); return wrap;
}
function eventDropdown(ev) {
  const wrap = el('div', 'dropdown');
  const toggle = el('button', 'btn btn-sm btn-outline-secondary dropdown-toggle', 'Akcje');
  toggle.type = 'button'; toggle.setAttribute('data-bs-toggle', 'dropdown'); toggle.setAttribute('aria-expanded', 'false');
  const menu = el('ul', 'dropdown-menu dropdown-menu-end');
  const add = (action, label, danger) => {
    const li = el('li');
    const item = el('button', 'dropdown-item' + (danger ? ' text-danger' : ''), label);
    item.type = 'button';
    if (action === 'details') item.onclick = () => loadEventDetail(ev.id);
    else if (action === 'edit') item.onclick = () => openEventDialog(ev, 'edit');
    else if (action === 'duplicate') item.onclick = () => openEventDialog(ev, 'duplicate');
    else if (action === 'apply') item.onclick = () => runEventAction(ev.id, 'apply-rewards', item);
    else item.onclick = () => runEventAction(ev.id, action, item);
    li.appendChild(item); menu.appendChild(li);
  };
  add('details', 'Szczegóły');
  if (ev.status === 'scheduled') {
    add('edit', 'Edytuj');
    add('start', 'Start');
    add('delete', 'Usuń', true);
  }
  if (ev.status === 'cancelled') add('delete', 'Usuń', true);
  if (ev.status === 'active') add('end', 'Zakończ');
  if (ev.status === 'scheduled' || ev.status === 'active') add('cancel', 'Anuluj', true);
  if (ev.status === 'ended') add('apply', 'Przyznaj nagrody');
  if (ev.status !== 'active') add('duplicate', 'Duplikuj');
  wrap.append(toggle, menu); return wrap;
}
function renderEvents() {
  const root = document.getElementById('eventsList');
  clear(root);
  if (!selectedGuild) { root.appendChild(el('p', 'text-body-secondary mb-0', 'Najpierw wybierz serwer.')); return; }
  const query = document.getElementById('eventSearch').value.trim().toLowerCase();
  const status = document.getElementById('eventStatusFilter').value;
  const type = document.getElementById('eventTypeFilter').value;
  const events = Array.from(eventsCache.values()).filter((ev) => {
    if (status && ev.status !== status) return false;
    if (type && ev.type !== type) return false;
    return !query || (ev.name + ' ' + ev.id).toLowerCase().includes(query);
  });
  if (!events.length) { root.appendChild(el('p', 'text-body-secondary mb-0', 'Brak eventów. Kliknij „Nowy event”.')); return; }
  const rows = events.map((ev) => {
    const name = el('div');
    name.appendChild(el('div', 'fw-semibold', ev.name));
    name.appendChild(el('div', 'small text-body-secondary font-monospace', ev.id));
    return [name, EVENT_TYPES[ev.type] || ev.type, eventBadge(EVENT_STATUS, ev.status), formatTime(ev.startsAt), formatTime(ev.endsAt), eventRule(ev), eventReward(ev), eventDropdown(ev)];
  });
  root.appendChild(eventTable(['Nazwa', 'Typ', 'Status', 'Start', 'Koniec', 'Zasada', 'Nagroda', 'Akcje'], rows));
}
async function loadEvents(guildId) {
  const guild = guildId || selectedGuild;
  const seq = ++eventsSeq;
  if (!guild) { eventsCache.clear(); selectedEventId = null; renderEvents(); return; }
  document.getElementById('eventsRefresh').disabled = true;
  document.getElementById('eventNew').disabled = true;
  setStatus('eventsStatus', 'Wczytywanie eventów…');
  try {
    const data = await api('/api/guilds/' + encodeURIComponent(guild) + '/events?limit=100');
    if (seq !== eventsSeq || guild !== selectedGuild) return;
    eventsCache = new Map((data.events || []).map((ev) => [ev.id, ev]));
    document.getElementById('eventsGuild').textContent = 'Serwer: ' + guild;
    renderEvents();
    setStatus('eventsStatus', data.hasMore ? 'Pokazano ' + data.events.length + ' (najnowsze)' : '');
  } catch (err) {
    if (seq !== eventsSeq || guild !== selectedGuild) return;
    setStatus('eventsStatus', issuesText(err.data) || err.message, true);
  } finally {
    if (seq === eventsSeq) {
      document.getElementById('eventsRefresh').disabled = false;
      document.getElementById('eventNew').disabled = false;
    }
  }
}
function eventField(labelText, input, hint) {
  const col = el('div', 'col-md-6');
  const label = el('label', 'form-label', labelText);
  label.htmlFor = input.id;
  input.classList.add(input.tagName === 'SELECT' ? 'form-select' : 'form-control');
  col.appendChild(label); col.appendChild(input);
  if (hint) col.appendChild(el('div', 'form-text', hint));
  return col;
}
function eventInput(type, value, min, max) {
  const input = el('input'); input.type = type;
  if (value !== undefined && value !== null) input.value = String(value);
  if (min !== undefined) input.min = String(min);
  if (max !== undefined) input.max = String(max);
  return input;
}
function buildEventFields(ev, lockType) {
  const wrap = el('div', 'row g-3');
  const name = eventInput('text', ev ? ev.name : ''); name.id = 'eventName'; name.required = true; name.maxLength = 100;
  wrap.appendChild(eventField('Nazwa', name, 'Nazwa widoczna w panelu i ogłoszeniu.'));
  const type = el('select'); type.id = 'eventType';
  Object.keys(EVENT_TYPES).forEach((key) => { const opt = el('option', '', EVENT_TYPES[key]); opt.value = key; type.appendChild(opt); });
  type.value = ev ? ev.type : 'contest';
  type.disabled = Boolean(lockType);
  wrap.appendChild(eventField('Typ', type, 'Konkurs = top N, kamień milowy = próg, własny = ręczne punkty.'));
  const starts = eventInput('datetime-local', toLocalInput(ev ? ev.startsAt : null) || toLocalInput(new Date().toISOString())); starts.id = 'eventStarts'; starts.required = true;
  wrap.appendChild(eventField('Start', starts));
  const ends = eventInput('datetime-local', toLocalInput(ev ? ev.endsAt : null) || toLocalInput(new Date(Date.now() + 7 * 86400000).toISOString())); ends.id = 'eventEnds'; ends.required = true;
  wrap.appendChild(eventField('Koniec', ends));
  const topN = eventInput('number', ev && ev.topN != null ? ev.topN : 1, 1, 100); topN.id = 'eventTopN';
  wrap.appendChild(eventField('Top N (konkurs)', topN, 'Ile miejsc dostaje nagrodę.'));
  const threshold = eventInput('number', ev && ev.threshold != null ? ev.threshold : 1, 1, 1000000); threshold.id = 'eventThreshold';
  wrap.appendChild(eventField('Próg (kamień milowy)', threshold, 'Minimalna liczba zatwierdzonych zaproszeń.'));
  const role = eventInput('text', ev ? ev.rewardRoleId : ''); role.id = 'eventRole'; role.pattern = '\\d{17,20}';
  wrap.appendChild(eventField('ID roli nagrody', role, 'Opcjonalnie. 17–20 cyfr.'));
  const bonus = eventInput('number', ev ? ev.rewardBonusInvites : 0, 0, 10000); bonus.id = 'eventBonus';
  wrap.appendChild(eventField('Bonusowe zaproszenia', bonus, '0 = brak bonusu.'));
  const channel = eventInput('text', ev ? ev.announceChannelId : ''); channel.id = 'eventChannel'; channel.pattern = '\\d{17,20}';
  wrap.appendChild(eventField('ID kanału ogłoszeń', channel, 'Opcjonalnie. 17–20 cyfr.'));
  return wrap;
}
function syncEventFields() {
  const type = document.getElementById('eventType').value;
  document.getElementById('eventTopN').parentElement.hidden = type !== 'contest';
  document.getElementById('eventThreshold').parentElement.hidden = type !== 'milestone';
}
function openEventDialog(ev, mode) {
  const dialog = document.getElementById('eventDialog');
  const form = document.getElementById('eventForm');
  const editing = mode === 'edit' && ev;
  const source = mode === 'duplicate' && ev ? Object.assign({}, ev, { name: ev.name + ' — kopia', startsAt: null, endsAt: null }) : ev;
  form.dataset.eventId = editing ? ev.id : '';
  document.getElementById('eventDialogTitle').textContent = editing ? 'Edytuj event' : 'Nowy event';
  document.getElementById('eventSave').textContent = editing ? 'Zapisz event' : 'Utwórz event';
  clear(document.getElementById('eventFields'));
  document.getElementById('eventFields').appendChild(buildEventFields(source, editing));
  document.getElementById('eventType').onchange = syncEventFields;
  syncEventFields();
  setStatus('eventFormStatus', '');
  bootstrap.Modal.getOrCreateInstance(dialog).show();
  document.getElementById('eventName').focus();
}
function closeEventDialog() {
  const dialog = document.getElementById('eventDialog');
  bootstrap.Modal.getOrCreateInstance(dialog).hide();
}
function validateEventForm() {
  const name = document.getElementById('eventName').value.trim();
  const startsAt = fromLocalInput(document.getElementById('eventStarts').value);
  const endsAt = fromLocalInput(document.getElementById('eventEnds').value);
  const type = document.getElementById('eventType').value;
  const topN = Number(document.getElementById('eventTopN').value);
  const threshold = Number(document.getElementById('eventThreshold').value);
  const role = document.getElementById('eventRole').value.trim();
  const bonus = Number(document.getElementById('eventBonus').value);
  const channel = document.getElementById('eventChannel').value.trim();
  const errors = [];
  if (!name) errors.push('Nazwa jest wymagana.');
  if (!startsAt || !endsAt || Date.parse(endsAt) <= Date.parse(startsAt)) errors.push('Koniec musi być po starcie.');
  if (role && !SNOWFLAKE.test(role)) errors.push('ID roli musi mieć 17–20 cyfr.');
  if (channel && !SNOWFLAKE.test(channel)) errors.push('ID kanału musi mieć 17–20 cyfr.');
  if (!Number.isInteger(bonus) || bonus < 0 || bonus > 10000) errors.push('Bonus: 0–10000.');
  if (type === 'contest' && (!Number.isInteger(topN) || topN < 1 || topN > 100)) errors.push('Top N: 1–100.');
  if (type === 'milestone' && (!Number.isInteger(threshold) || threshold < 1 || threshold > 1000000)) errors.push('Próg: 1–1000000.');
  if (errors.length) { setStatus('eventFormStatus', errors.join(' '), true); return null; }
  return { name, type, startsAt, endsAt, topN: type === 'contest' ? topN : null, threshold: type === 'milestone' ? threshold : null, rewardRoleId: role || null, rewardBonusInvites: bonus, announceChannelId: channel || null };
}
async function saveEvent(e) {
  e.preventDefault();
  if (!selectedGuild) { setStatus('eventFormStatus', 'Najpierw wybierz serwer.', true); return; }
  const payload = validateEventForm();
  if (!payload) return;
  const form = document.getElementById('eventForm');
  const eventId = form.dataset.eventId;
  const save = document.getElementById('eventSave');
  save.disabled = true;
  setStatus('eventFormStatus', 'Zapisywanie…');
  try {
    const base = '/api/guilds/' + encodeURIComponent(selectedGuild) + '/events';
    const body = eventId ? Object.assign({}, payload) : payload;
    if (eventId) delete body.type;
    const data = await api(eventId ? base + '/' + encodeURIComponent(eventId) : base, { method: eventId ? 'PATCH' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const saved = data.event || data;
    closeEventDialog();
    await loadEvents(selectedGuild);
    if (!eventId && saved.id) await loadEventDetail(saved.id);
    setStatus('eventsStatus', eventId ? 'Zapisano event.' : 'Utworzono event.');
    showToast(eventId ? 'Zapisano event.' : 'Utworzono event.');
  } catch (err) {
    setStatus('eventFormStatus', issuesText(err.data) || err.message, true);
  } finally { save.disabled = false; }
}
async function runEventAction(id, action, button) {
  if (!selectedGuild) return;
  const confirmations = { start: 'Uruchomić event?', end: 'Zakończyć event? Ranking zostanie zamknięty.', cancel: 'Anulować event?', apply: 'Przyznać nagrody? Operacja jest idempotentna; nieudane próby ponowi scheduler.', delete: 'Usunąć event? Tej operacji nie można cofnąć.' };
  const confirmKey = action === 'apply-rewards' ? 'apply' : action;
  if (confirmations[confirmKey] && !confirm(confirmations[confirmKey])) return;
  if (button) button.disabled = true;
  try {
    const base = '/api/guilds/' + encodeURIComponent(selectedGuild) + '/events/' + encodeURIComponent(id);
    let message = 'Wykonano akcję.';
    if (action === 'delete') { await api(base, { method: 'DELETE' }); if (selectedEventId === id) closeEventDetail(); }
    else {
      const data = await api(base + '/' + action, { method: 'POST', headers: { 'content-type': 'application/json' } });
      if (action === 'apply-rewards') {
        if (data.granted) {
          const g = data.granted;
          message = 'Nagrody — role: ' + g.grantedRole + ', bonus: ' + g.grantedBonus + ', błędy: ' + g.failed + ', oczekuje: ' + g.pending + '.';
        } else {
          message = 'Przygotowano nagrody (' + data.prepared + '); przyzna je bot.';
        }
      }
    }
    await loadEvents(selectedGuild);
    if (selectedEventId) await loadEventDetail(selectedEventId);
    setStatus('eventsStatus', message);
    showToast(message);
  } catch (err) { setStatus('eventsStatus', issuesText(err.data) || err.message, true); }
  finally { if (button) button.disabled = false; }
}
function closeEventDetail() { selectedEventId = null; const detail = document.getElementById('eventDetail'); detail.hidden = true; clear(detail); }
async function loadEventDetail(id) {
  if (!selectedGuild) return;
  const ev = eventsCache.get(id);
  if (!ev) return;
  selectedEventId = id;
  const detail = document.getElementById('eventDetail'); detail.hidden = false; clear(detail);
  const card = el('div', 'card'); const body = el('div', 'card-body');
  const header = el('div', 'd-flex flex-wrap justify-content-between align-items-center gap-2 mb-3');
  const title = el('div'); title.appendChild(el('h3', 'h5 mb-0', ev.name)); title.appendChild(el('div', 'small text-body-secondary', ev.id)); header.appendChild(title);
  const actions = el('div', 'd-flex gap-2');
  const close = el('button', 'btn btn-sm btn-outline-secondary', 'Zamknij'); close.type = 'button'; close.onclick = closeEventDetail; actions.appendChild(close);
  if (ev.status === 'ended') { const apply = el('button', 'btn btn-sm btn-outline-success', 'Przyznaj nagrody'); apply.type = 'button'; apply.onclick = () => runEventAction(ev.id, 'apply-rewards', apply); actions.appendChild(apply); }
  header.appendChild(actions); body.appendChild(header);
  body.appendChild(el('div', 'mb-3', 'Typ: ' + (EVENT_TYPES[ev.type] || ev.type) + ' · Status: ' + (EVENT_STATUS[ev.status] ? EVENT_STATUS[ev.status][0] : ev.status) + ' · Zasada: ' + eventRule(ev) + ' · Nagroda: ' + eventReward(ev)));
  body.appendChild(el('div', 'small text-body-secondary mb-3', 'Start: ' + formatTime(ev.startsAt) + ' · Koniec: ' + formatTime(ev.endsAt)));
  if (ev.type === 'custom' && ev.status !== 'ended' && ev.status !== 'cancelled') {
    const entryForm = el('form', 'row g-2 mb-3');
    const user = eventInput('text', ''); user.id = 'entryUser'; user.placeholder = 'ID użytkownika'; user.classList.add('form-control', 'form-control-sm');
    const score = eventInput('number', 0, -1000000, 1000000); score.id = 'entryScore'; score.classList.add('form-control', 'form-control-sm');
    const note = eventInput('text', ''); note.id = 'entryNote'; note.placeholder = 'notatka'; note.classList.add('form-control', 'form-control-sm');
    const submit = el('button', 'btn btn-sm btn-primary', 'Dodaj / zmień punkty'); submit.type = 'submit';
    const remove = el('button', 'btn btn-sm btn-outline-danger mt-1', 'Usuń punkty'); remove.type = 'button';
    remove.onclick = async () => {
      const userId = user.value.trim();
      if (!SNOWFLAKE.test(userId)) { setStatus('eventsStatus', 'ID użytkownika musi mieć 17–20 cyfr.', true); return; }
      if (!confirm('Usunąć punkty użytkownika ' + userId + '?')) return;
      try {
        await api('/api/guilds/' + encodeURIComponent(selectedGuild) + '/events/' + encodeURIComponent(id) + '/entries/' + encodeURIComponent(userId), { method: 'DELETE' });
        await loadEventDetail(id);
      } catch (err) { setStatus('eventsStatus', issuesText(err.data) || err.message, true); }
    };
    const col = (node) => { const c = el('div', 'col-md-3'); c.appendChild(node); entryForm.appendChild(c); };
    col(user); col(score); col(note); const btnCol = el('div', 'col-md-3 d-grid'); btnCol.append(submit, remove); entryForm.appendChild(btnCol);
    entryForm.onsubmit = async (e) => {
      e.preventDefault();
      const userId = user.value.trim();
      if (!SNOWFLAKE.test(userId)) { setStatus('eventsStatus', 'ID użytkownika musi mieć 17–20 cyfr.', true); return; }
      try {
        await api('/api/guilds/' + encodeURIComponent(selectedGuild) + '/events/' + encodeURIComponent(id) + '/entries/' + encodeURIComponent(userId), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ score: Number(score.value), note: note.value.trim() || null }) });
        await loadEventDetail(id);
      } catch (err) { setStatus('eventsStatus', issuesText(err.data) || err.message, true); }
    };
    body.appendChild(entryForm);
  }
  const tabs = el('ul', 'nav nav-tabs'); tabs.setAttribute('role', 'tablist');
  const rankTab = el('li', 'nav-item'); const rankBtn = el('button', 'nav-link active', 'Ranking'); rankBtn.type = 'button'; rankBtn.setAttribute('data-bs-toggle', 'tab'); rankBtn.setAttribute('data-bs-target', '#eventRankingPane'); rankBtn.setAttribute('role', 'tab');
  const awardTab = el('li', 'nav-item'); const awardBtn = el('button', 'nav-link', 'Historia nagród'); awardBtn.type = 'button'; awardBtn.setAttribute('data-bs-toggle', 'tab'); awardBtn.setAttribute('data-bs-target', '#eventAwardsPane'); awardBtn.setAttribute('role', 'tab');
  rankTab.appendChild(rankBtn); awardTab.appendChild(awardBtn); tabs.append(rankTab, awardTab);
  const panes = el('div', 'tab-content border border-top-0 rounded-bottom p-3');
  const rankingBox = el('div', 'tab-pane fade show active'); rankingBox.id = 'eventRankingPane';
  const awardsBox = el('div', 'tab-pane fade'); awardsBox.id = 'eventAwardsPane';
  panes.append(rankingBox, awardsBox); body.append(tabs, panes); card.appendChild(body); detail.appendChild(card);
  try {
    const base = '/api/guilds/' + encodeURIComponent(selectedGuild) + '/events/' + encodeURIComponent(id);
    const [board, awards] = await Promise.all([api(base + '/leaderboard'), api(base + '/awards')]);
    clear(rankingBox); rankingBox.id = 'eventRankingPane';
    if (!board.entries.length) rankingBox.appendChild(el('p', 'text-body-secondary mb-0', 'Brak wpisów.'));
    else rankingBox.appendChild(eventTable(['#', 'Użytkownik', 'Wynik', 'Kwalifikacja'], board.entries.map((entry) => [entry.rank, userCell(entry.userId, entry.displayName), entry.score, board.qualifiers.some((q) => q.userId === entry.userId) ? 'kwalifikuje się' : '—'])));
    clear(awardsBox); awardsBox.id = 'eventAwardsPane';
    const counts = awards.counts || {};
    awardsBox.appendChild(el('div', 'small text-body-secondary mb-2', 'Oczekuje: ' + (counts.pending || 0) + ' · Przyznano: ' + (counts.granted || 0) + ' · Błędy: ' + (counts.failed || 0) + ' · Cofnięto: ' + (counts.revoked || 0)));
    if (!awards.awards.length) awardsBox.appendChild(el('p', 'text-body-secondary mb-0', 'Brak nagród.'));
    else awardsBox.appendChild(eventTable(['Użytkownik', 'Typ', 'Wartość', 'Status', 'Powód'], awards.awards.map((award) => [userCell(award.userId, award.displayName), award.awardType === 'role' ? 'Rola' : 'Bonus', award.roleId || award.amount || '—', AWARD_STATUS[award.status] ? AWARD_STATUS[award.status][0] : award.status, award.reason || '—'])));
  } catch (err) { rankingBox.appendChild(el('p', 'text-danger', issuesText(err.data) || err.message)); }
}
document.getElementById('eventNew').onclick = () => openEventDialog(null, 'create');
document.getElementById('eventsRefresh').onclick = () => { if (selectedGuild) loadEvents(selectedGuild); };
document.getElementById('eventDialogClose').onclick = closeEventDialog;
document.getElementById('eventCancel').onclick = closeEventDialog;
document.getElementById('eventForm').onsubmit = saveEvent;
document.getElementById('eventSearch').addEventListener('input', renderEvents);
document.getElementById('eventStatusFilter').addEventListener('change', renderEvents);
document.getElementById('eventTypeFilter').addEventListener('change', renderEvents);
document.getElementById('seriesForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!selectedGuild) { setStatus('seriesStatus', 'Najpierw wybierz serwer.', true); return; }
  const type = document.getElementById('seriesType').value;
  const role = document.getElementById('seriesRole').value.trim();
  const channel = document.getElementById('seriesChannel').value.trim();
  if (role && !SNOWFLAKE.test(role)) { setStatus('seriesStatus', 'ID roli musi mieć 17–20 cyfr.', true); return; }
  if (channel && !SNOWFLAKE.test(channel)) { setStatus('seriesStatus', 'ID kanału musi mieć 17–20 cyfr.', true); return; }
  const payload = {
    name: document.getElementById('seriesName').value.trim(),
    type,
    cadence: 'monthly',
    dayOfMonth: Number(document.getElementById('seriesDay').value),
    durationDays: Number(document.getElementById('seriesDuration').value),
    topN: type === 'contest' ? Number(document.getElementById('seriesTopN').value) : null,
    threshold: type === 'milestone' ? Number(document.getElementById('seriesThreshold').value) : null,
    rewardRoleId: role || null,
    rewardBonusInvites: Number(document.getElementById('seriesBonus').value),
    announceChannelId: channel || null,
  };
  setStatus('seriesStatus', 'Tworzenie serii…');
  try {
    await api('/api/guilds/' + encodeURIComponent(selectedGuild) + '/event-series', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    setStatus('seriesStatus', 'Utworzono serię i pierwszy event.');
    document.getElementById('seriesForm').reset();
    await loadEvents(selectedGuild);
    await loadSeries(selectedGuild);
  } catch (err) { setStatus('seriesStatus', issuesText(err.data) || err.message, true); }
};
let seriesCache = [];
function seriesSchedule(series) {
  if (series.cadence !== 'monthly') return 'jednorazowo, ' + series.durationDays + ' dni';
  return 'co miesiąc, dzień ' + (series.dayOfMonth == null ? '—' : series.dayOfMonth) + ', ' + series.durationDays + ' dni';
}
function renderSeries() {
  const root = document.getElementById('seriesList');
  if (!root) return;
  clear(root);
  if (!seriesCache.length) { root.appendChild(el('p', 'text-body-secondary mb-0', 'Brak serii.')); return; }
  const rows = seriesCache.map((series) => {
    const name = el('div');
    name.appendChild(el('div', 'fw-semibold', series.name));
    name.appendChild(el('div', 'small text-body-secondary font-monospace', series.id));
    const actions = el('div', 'd-flex gap-1');
    if (series.active) {
      const deactivate = el('button', 'btn btn-sm btn-outline-warning', 'Dezaktywuj');
      deactivate.type = 'button';
      deactivate.onclick = () => runSeriesAction(series.id, 'deactivate', deactivate);
      actions.appendChild(deactivate);
    }
    const remove = el('button', 'btn btn-sm btn-outline-danger', 'Usuń');
    remove.type = 'button';
    remove.onclick = () => runSeriesAction(series.id, 'delete', remove);
    actions.appendChild(remove);
    return [name, EVENT_TYPES[series.type] || series.type, seriesSchedule(series), series.active ? 'aktywna' : 'wstrzymana', actions];
  });
  root.appendChild(eventTable(['Nazwa', 'Typ', 'Harmonogram', 'Status', 'Akcje'], rows));
}
async function loadSeries(guildId) {
  const guild = guildId || selectedGuild;
  if (!guild) { seriesCache = []; renderSeries(); return; }
  try {
    const data = await api('/api/guilds/' + encodeURIComponent(guild) + '/event-series');
    if (selectedGuild && guild !== selectedGuild) return;
    seriesCache = data.series || [];
    renderSeries();
  } catch (err) { setStatus('seriesStatus', issuesText(err.data) || err.message, true); }
}
async function runSeriesAction(id, action, button) {
  if (!selectedGuild) return;
  const question = action === 'delete' ? 'Usunąć serię? Tej operacji nie można cofnąć.' : 'Dezaktywować serię? Nowe eventy nie będą tworzone.';
  if (!confirm(question)) return;
  if (button) button.disabled = true;
  const base = '/api/guilds/' + encodeURIComponent(selectedGuild) + '/event-series/' + encodeURIComponent(id);
  try {
    if (action === 'delete') await api(base, { method: 'DELETE' });
    else await api(base, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ active: false }) });
    await loadSeries(selectedGuild);
    await loadEvents(selectedGuild);
    setStatus('seriesStatus', action === 'delete' ? 'Usunięto serię.' : 'Dezaktywowano serię.');
  } catch (err) { setStatus('seriesStatus', issuesText(err.data) || err.message, true); }
  finally { if (button) button.disabled = false; }
}
loadOverview();
loadGuilds();
loadSettings();
</script>
</body>
</html>`;

    const loginPage = (error = ''): string => `<!doctype html>
<html lang="pl" data-bs-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Invite Tracker Admin — Login</title>
<link rel="stylesheet" href="/assets/bootstrap.min.css" />
</head>
<body class="bg-body-tertiary">
<main class="container py-5" style="max-width: 420px">
  <div class="card shadow-sm">
    <div class="card-body">
      <h1 class="h4 card-title mb-3">Invite Tracker Admin</h1>
      ${error ? `<div class="alert alert-danger py-2" role="alert">${escapeHtml(error)}</div>` : ''}
      <form method="post" action="/login">
        <label class="form-label" for="token">Hasło panelu</label>
        <input class="form-control mb-3" id="token" name="token" type="password" autofocus required autocomplete="current-password" />
        <button class="btn btn-primary w-100" type="submit">Zaloguj</button>
      </form>
    </div>
  </div>
</main>
</body>
</html>`;

    async function fetchHandler(req: Request): Promise<Response> {
        const url = new URL(req.url);
        if (url.pathname === '/assets/bootstrap.bundle.min.js') {
            return new Response(Bun.file(BOOTSTRAP_JS), {
                headers: {
                    'content-type': 'application/javascript; charset=utf-8',
                    'cache-control': 'public, max-age=86400',
                    ...securityHeaders(),
                },
            });
        }
        if (url.pathname === '/assets/bootstrap.min.css') {
            return new Response(Bun.file(BOOTSTRAP_CSS), {
                headers: {
                    'content-type': 'text/css; charset=utf-8',
                    'cache-control': 'public, max-age=86400',
                    ...securityHeaders(),
                },
            });
        }
        if (url.pathname === '/login') {
            if (req.method === 'GET') {
                if (checkAuth(req)) {
                    return Response.redirect(new URL('/', url).toString(), 302);
                }
                return htmlPageResponse(loginPage());
            }
            if (req.method === 'POST') {
                const ip = clientIp(req);
                if (!sameOrigin(req, url)) {
                    return json({ error: 'invalid origin' }, 403);
                }
                const ipNow = Date.now();
                pruneMap(loginAttempts, ipNow);
                const attempts = (loginAttempts.get(ip) ?? []).filter((t) => ipNow - t < 60_000);
                if (attempts.length >= 10) {
                    return htmlPageResponse(loginPage('Zbyt wiele prób. Spróbuj ponownie za minutę.'), 429, {
                        'retry-after': '60',
                    });
                }
                let submitted: string;
                try {
                    const form = await req.formData();
                    submitted = String(form.get('token') ?? '');
                } catch {
                    return htmlPageResponse(loginPage('Nieprawidłowy formularz'), 400);
                }
                if (!options.token || safeEqual(submitted, options.token)) {
                    loginAttempts.delete(ip);
                    const sessionId = createSession();
                    const secure = url.protocol === 'https:' ? '; Secure' : '';
                    return new Response(null, {
                        status: 302,
                        headers: {
                            location: '/',
                            'set-cookie': `admin_session=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secure}`,
                            ...securityHeaders(),
                        },
                    });
                }
                attempts.push(ipNow);
                loginAttempts.set(ip, attempts.slice(-10));
                return htmlPageResponse(loginPage('Nieprawidłowe hasło'), 401);
            }
        }
        if (url.pathname === '/logout' && req.method === 'POST') {
            if (!sameOrigin(req, url)) return json({ error: 'invalid origin' }, 403);
            destroySession(getCookie(req, 'admin_session'));
            return new Response(null, {
                status: 302,
                headers: {
                    location: '/login',
                    'set-cookie': 'admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
                    ...securityHeaders(),
                },
            });
        }
        if (url.pathname === '/' || url.pathname === '/index.html') {
            if (!checkAuth(req)) {
                return Response.redirect(new URL('/login', url).toString(), 302);
            }
            return new Response(html, {
                headers: {
                    'content-type': 'text/html; charset=utf-8',
                    'cache-control': 'no-store',
                    'x-content-type-options': 'nosniff',
                    'x-frame-options': 'DENY',
                    'referrer-policy': 'no-referrer',
                    'content-security-policy':
                        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
                },
            });
        }
        if (url.pathname.startsWith('/api/')) {
            try {
                return await handleApi(req, url);
            } catch (error) {
                console.error('[admin] API error:', error);
                return json({ error: 'internal server error' }, 500);
            }
        }
        return new Response('not found', { status: 404, headers: securityHeaders() });
    }

    return { fetch: fetchHandler };
}

export interface AdminServerOptions {
    port?: number;
    host?: string;
    token?: string;
    dbPath?: string;
    client?: AppClient;
}

export interface AdminServerHandle {
    stop(): void;
}

export function startAdminServer(options: AdminServerOptions = {}): AdminServerHandle {
    envVars.DISCORD_TOKEN ??= 'admin-panel-placeholder';
    envVars.CLIENT_ID ??= '000000000000000000';

    const token = options.token ?? envVars.ADMIN_TOKEN;
    if (token && token.length < 16) {
        throw new Error('ADMIN_TOKEN must be at least 16 characters');
    }
    if (token && token.length < 32) {
        console.warn('[admin] ADMIN_TOKEN is shorter than 32 characters; use a longer token.');
    }
    const parsedPort = options.port ?? Number(envVars.ADMIN_PORT ?? 3000);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000;
    const host = options.host ?? envVars.ADMIN_HOST ?? '127.0.0.1';
    const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (!loopback && !token) {
        throw new Error('ADMIN_TOKEN is required when ADMIN_HOST is not loopback');
    }
    if (!token && process.env['ADMIN_ALLOW_INSECURE'] !== '1') {
        throw new Error('ADMIN_TOKEN is required unless ADMIN_ALLOW_INSECURE=1');
    }
    const dbPath = options.dbPath ?? envVars.ADMIN_DB_PATH ?? envVars.DATABASE_PATH ?? './invites.db';
    const db = createDb(dbPath);
    if (dbPath !== ':memory:') {
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
            const file = `${dbPath}${suffix}`;
            if (existsSync(file)) {
                try {
                    chmodSync(file, 0o600);
                } catch {
                    console.warn(`[admin] Could not set permissions to 0600 for ${file}`);
                }
            }
        }
    }
    let server: ReturnType<typeof Bun.serve> | undefined;
    const app = createAdminApp(db, {
        ...(token ? { token } : { allowInsecure: true }),
        ...(options.client ? { client: options.client } : {}),
        clientIp: (req) => server?.requestIP(req)?.address ?? 'local',
    });
    server = Bun.serve({ port, hostname: host, fetch: app.fetch, maxRequestBodySize: 1_000_000 });
    console.log(`Admin panel listening on http://${host}:${port}`);
    return {
        stop() {
            server?.stop(true);
            db.close();
        },
    };
}

if (import.meta.main) {
    startAdminServer();
}
