import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { validateEnvSetting } from '@/config/env.ts';
import { KNOWN_SETTING_KEYS } from '@/config/settings.ts';
import { createDb } from '@/db/client.ts';
import type { ConfigKey } from '@/db/repositories/guild-config.ts';
import { createRepositories } from '@/db/repositories/index.ts';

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

export interface AdminAppOptions {
    token?: string;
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
        locale: z.enum(['en', 'custom']).nullable().optional(),
        anti_cheat_window_days: z.union([z.literal(null), z.coerce.number().int().min(0).max(365)]).optional(),
        min_account_age_days: z.union([z.literal(null), z.coerce.number().int().min(0).max(365)]).optional(),
        log_channel_id: z
            .string()
            .regex(/^\d{17,20}$/)
            .nullable()
            .optional(),
    })
    .strict();

function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        },
    });
}

function payloadTooLarge(req: Request): boolean {
    const contentLength = Number(req.headers.get('content-length') ?? 0);
    return Number.isFinite(contentLength) && contentLength > 1_000_000;
}

function unauthorized(): Response {
    return json({ error: 'unauthorized' }, 401);
}

function getCookie(req: Request, name: string): string | null {
    const header = req.headers.get('cookie');
    if (!header) return null;
    for (const part of header.split(';')) {
        const [key, ...rest] = part.trim().split('=');
        if (key === name) return decodeURIComponent(rest.join('='));
    }
    return null;
}

function checkAuth(req: Request, token: string | undefined): boolean {
    if (!token) return true;
    const header = req.headers.get('authorization') ?? '';
    if (header === `Bearer ${token}`) return true;
    return getCookie(req, 'admin_session') === token;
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
        locale: (text('LOCALE_LANG', 'en') === 'custom' ? 'custom' : 'en') as 'en' | 'custom',
        anti_cheat_window_days: num('ANTI_CHEAT_WINDOW_DAYS', 30),
        min_account_age_days: num('MIN_ACCOUNT_AGE_DAYS', 0),
        log_channel_id: null as string | null,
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
              updatedAt: row.updatedAt,
          }
        : { ...defaults, updatedAt: null };
}

function maskSetting(key: string, value: string): string {
    if (/TOKEN|SECRET|PASSWORD|KEY/i.test(key) && value.length > 4) {
        return `${'*'.repeat(Math.max(0, value.length - 4))}${value.slice(-4)}`;
    }
    return value;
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
            [string, number]
        >(
            `SELECT ui.userId,
                    ui.inviteCode,
                    COUNT(tj.id) AS joins,
                    SUM(CASE WHEN tj.status = 'validated' THEN 1 ELSE 0 END) AS validated,
                    COALESCE(bi.amount, 0) AS bonus
             FROM UserInvites ui
             LEFT JOIN TrackedJoins tj ON tj.guildId = ui.guildId AND tj.inviterId = ui.userId
             LEFT JOIN BonusInvites bi ON bi.guildId = ui.guildId AND bi.userId = ui.userId
             WHERE ui.guildId = ?
             GROUP BY ui.userId, ui.inviteCode, bi.amount
             ORDER BY joins DESC, validated DESC, ui.userId ASC
             LIMIT ?`,
        )
        .all(guildId, limit);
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
             ORDER BY joinTimestamp DESC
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

export function createAdminApp(db: Database, options: AdminAppOptions = {}) {
    const repos = createRepositories(db);

    async function handleApi(req: Request, url: URL): Promise<Response> {
        if (!checkAuth(req, options.token)) return unauthorized();

        const guildMatch = url.pathname.match(/^\/api\/guilds\/([^/]+)\/?$/);
        if (url.pathname === '/api/health') {
            return json({ ok: true, db: 'sqlite' });
        }

        const settingsMatch = url.pathname.match(/^\/api\/settings\/([^/]+)\/?$/);
        if (url.pathname === '/api/settings' && req.method === 'GET') {
            const rows = repos.appSettings.list();
            return json({
                settings: rows.map((r) => ({ key: r.key, value: maskSetting(r.key, r.value), updatedAt: r.updatedAt })),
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
            return json({
                guilds: listGuildIds(db).length,
                counts: {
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
                case 'invites':
                    return json({ guildId, inviters: topInviters(db, guildId, limit) });
                case 'joins':
                    return json({ guildId, joins: recentJoins(db, guildId, limit) });
                case 'labels':
                    return json({ guildId, labels: inviteLabels(db, guildId) });
                case 'role-rewards':
                    return json({ guildId, roleRewards: roleRewards(db, guildId) });
            }
        }

        if (url.pathname === '/api/guilds' && req.method === 'GET') {
            return json({ guilds: listGuildIds(db) });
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
                });
                applyConfig();
                return json({ guildId, config: readGuildConfig(db, guildId) });
            }
            if (req.method === 'DELETE') {
                repos.guildConfig.deleteForGuild(guildId);
                return json({ deleted: true });
            }
        }

        return json({ error: 'not found' }, 404);
    }

    const html = `<!doctype html>
<html lang="en" data-bs-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Invite Tracker Admin</title>
<link rel="stylesheet" href="/assets/bootstrap.min.css" />
<style>
pre.json { max-height: 420px; overflow: auto; background: var(--bs-tertiary-bg); padding: 1rem; border-radius: .5rem; }
.guild-item { cursor: pointer; }
</style>
</head>
<body>
<nav class="navbar bg-body-tertiary border-bottom mb-4">
  <div class="container">
    <span class="navbar-brand mb-0 h1">Invite Tracker Admin</span>
    <form method="post" action="/logout"><button class="btn btn-sm btn-outline-secondary" type="submit">Logout</button></form>
  </div>
</nav>
<main class="container pb-5">
  <div class="row g-4">
    <div class="col-lg-6">
      <div class="card h-100">
        <div class="card-body">
          <h2 class="h5 card-title">Global settings (Bun SQL)</h2>
          <ul id="settings" class="list-group list-group-flush mb-3"></ul>
          <div class="row g-2">
            <div class="col"><input id="settingKey" class="form-control" placeholder="DISCORD_TOKEN" /></div>
            <div class="col"><input id="settingValue" class="form-control" placeholder="value" /></div>
            <div class="col-auto"><button id="saveSetting" class="btn btn-primary">Save</button></div>
          </div>
          <div id="settingsStatus" class="form-text"></div>
        </div>
      </div>
    </div>
    <div class="col-lg-6">
      <div class="card h-100">
        <div class="card-body">
          <h2 class="h5 card-title">Overview</h2>
          <pre id="overview" class="json mb-0">Loading…</pre>
        </div>
      </div>
    </div>
  </div>

  <div class="card my-4">
    <div class="card-body">
      <h2 class="h5 card-title">Guilds</h2>
      <ul id="guilds" class="list-group list-group-flush mb-3"></ul>
      <div class="row g-2">
        <div class="col"><input id="newGuild" class="form-control" placeholder="Guild ID (17-20 digits)" /></div>
        <div class="col-auto"><button id="loadNew" class="btn btn-secondary">Load</button></div>
      </div>
    </div>
  </div>

  <div class="card mb-4">
    <div class="card-body">
      <h2 class="h5 card-title">Config</h2>
      <form id="configForm" class="row g-3">
        <div class="col-md-6">
          <label class="form-label" for="validation_period_days">Validation period (days)</label>
          <input class="form-control" id="validation_period_days" name="validation_period_days" type="number" min="0" max="365" />
        </div>
        <div class="col-md-6">
          <label class="form-label" for="welcome_channel_id">Welcome channel ID</label>
          <input class="form-control" id="welcome_channel_id" name="welcome_channel_id" />
        </div>
        <div class="col-12">
          <label class="form-label" for="welcome_template">Welcome template</label>
          <textarea class="form-control" id="welcome_template" name="welcome_template" rows="3"></textarea>
        </div>
        <div class="col-md-4">
          <label class="form-label" for="locale">Locale</label>
          <select class="form-select" id="locale" name="locale">
            <option value="en">en</option>
            <option value="custom">custom</option>
          </select>
        </div>
        <div class="col-md-4">
          <label class="form-label" for="anti_cheat_window_days">Anti-cheat window (days)</label>
          <input class="form-control" id="anti_cheat_window_days" name="anti_cheat_window_days" type="number" min="0" max="365" />
        </div>
        <div class="col-md-4">
          <label class="form-label" for="min_account_age_days">Min account age (days)</label>
          <input class="form-control" id="min_account_age_days" name="min_account_age_days" type="number" min="0" max="365" />
        </div>
        <div class="col-md-6">
          <label class="form-label" for="log_channel_id">Log channel ID</label>
          <input class="form-control" id="log_channel_id" name="log_channel_id" />
        </div>
        <div class="col-12 d-flex gap-2">
          <button type="submit" class="btn btn-primary">Save</button>
          <button type="button" id="resetBtn" class="btn btn-outline-danger">Reset guild config</button>
        </div>
      </form>
      <div id="status" class="form-text"></div>
    </div>
  </div>

  <div class="card">
    <div class="card-body">
      <h2 class="h5 card-title">Guild data</h2>
      <pre id="guildData" class="json mb-0">Select a guild.</pre>
    </div>
  </div>
</main>
<script>
function headers() {
  return { 'content-type': 'application/json' };
}
let currentGuild = null;
let loadedConfig = {};
async function loadGuilds() {
  const res = await fetch('/api/guilds', { headers: headers() });
  const data = await res.json();
  if (!res.ok) { document.getElementById('status').textContent = data.error || 'Failed to load guilds'; return; }
  const ul = document.getElementById('guilds');
  ul.innerHTML = '';
  (data.guilds || []).forEach((g) => {
    const li = document.createElement('li');
    li.className = 'list-group-item list-group-item-action guild-item';
    li.textContent = g;
    li.tabIndex = 0;
    li.onclick = () => loadConfig(g);
    li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') loadConfig(g); };
    ul.appendChild(li);
  });
}
async function loadConfig(guildId) {
  currentGuild = guildId;
  const res = await fetch('/api/guilds/' + encodeURIComponent(guildId), { headers: headers() });
  const data = await res.json();
  if (!res.ok) {
    document.getElementById('status').textContent = data.error || 'Failed to load guild';
    return;
  }
  const cfg = data.config || {};
  loadedConfig = cfg;
  const form = document.getElementById('configForm');
  for (const key of ['validation_period_days','welcome_channel_id','welcome_template','locale','anti_cheat_window_days','min_account_age_days','log_channel_id']) {
    const el = form.elements.namedItem(key);
    if (el) el.value = cfg[key] ?? '';
  }
  document.getElementById('status').textContent = 'Loaded ' + guildId;
  loadGuildData(guildId);
}
document.getElementById('loadNew').onclick = () => {
  const id = document.getElementById('newGuild').value.trim();
  if (id) loadConfig(id);
};
document.getElementById('configForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!currentGuild) { document.getElementById('status').textContent = 'No guild selected'; return; }
  const form = e.target;
  const payload = {};
  for (const key of ['validation_period_days','welcome_channel_id','welcome_template','locale','anti_cheat_window_days','min_account_age_days','log_channel_id']) {
    const v = form.elements.namedItem(key).value;
    const original = loadedConfig[key] ?? '';
    if (String(original) !== String(v)) payload[key] = v === '' ? null : v;
  }
  const res = await fetch('/api/guilds/' + encodeURIComponent(currentGuild), {
    method: 'PUT', headers: headers(), body: JSON.stringify(payload),
  });
  const data = await res.json();
  document.getElementById('status').textContent = res.ok ? 'Saved' : (data.error || 'Error');
  if (res.ok) { loadedConfig = data.config; loadGuilds(); }
};
document.getElementById('resetBtn').onclick = async () => {
  if (!currentGuild) return;
  if (!confirm('Reset guild config to defaults?')) return;
  const res = await fetch('/api/guilds/' + encodeURIComponent(currentGuild), { method: 'DELETE', headers: headers() });
  const data = await res.json();
  document.getElementById('status').textContent = res.ok ? 'Reset' : (data.error || 'Error');
  if (res.ok) { loadedConfig = {}; loadConfig(currentGuild); loadGuilds(); }
};
async function loadSettings() {
  const res = await fetch('/api/settings', { headers: headers() });
  const data = await res.json();
  if (!res.ok) { document.getElementById('settingsStatus').textContent = data.error || 'Failed to load settings'; return; }
  const ul = document.getElementById('settings');
  ul.innerHTML = '';
  (data.settings || []).forEach((s) => {
    const li = document.createElement('li');
    li.className = 'list-group-item d-flex justify-content-between align-items-center';
    li.textContent = s.key + ' = ' + s.value;
    const btn = document.createElement('button');
    btn.textContent = 'Delete';
    btn.className = 'btn btn-sm btn-outline-danger';
    btn.onclick = async () => {
      const del = await fetch('/api/settings/' + encodeURIComponent(s.key), { method: 'DELETE', headers: headers() });
      if (!del.ok) { const err = await del.json(); document.getElementById('settingsStatus').textContent = err.error || 'Delete failed'; return; }
      loadSettings();
    };
    li.appendChild(btn);
    ul.appendChild(li);
  });
}
async function loadOverview() {
  const res = await fetch('/api/overview', { headers: headers() });
  const data = await res.json();
  document.getElementById('overview').textContent = res.ok ? JSON.stringify(data, null, 2) : (data.error || 'Failed to load overview');
}
async function loadGuildData(guildId) {
  const base = '/api/guilds/' + encodeURIComponent(guildId);
  try {
    const [overview, invites, joins, labels, rewards] = await Promise.all([
      fetch(base + '/overview', { headers: headers() }).then((r) => r.json()),
      fetch(base + '/invites?limit=25', { headers: headers() }).then((r) => r.json()),
      fetch(base + '/joins?limit=25', { headers: headers() }).then((r) => r.json()),
      fetch(base + '/labels', { headers: headers() }).then((r) => r.json()),
      fetch(base + '/role-rewards', { headers: headers() }).then((r) => r.json()),
    ]);
    document.getElementById('guildData').textContent = JSON.stringify({ overview, invites, joins, labels, rewards }, null, 2);
  } catch (err) {
    document.getElementById('guildData').textContent = 'Failed to load guild data: ' + err;
  }
}
document.getElementById('saveSetting').onclick = async () => {
  const key = document.getElementById('settingKey').value.trim();
  const value = document.getElementById('settingValue').value;
  const res = await fetch('/api/settings', { method: 'PUT', headers: headers(), body: JSON.stringify({ key, value }) });
  const data = await res.json();
  document.getElementById('settingsStatus').textContent = res.ok ? 'Saved ' + data.key : (data.error + (data.issues ? ': ' + JSON.stringify(data.issues) : '') || 'Error');
  if (res.ok) { document.getElementById('settingKey').value = ''; document.getElementById('settingValue').value = ''; loadSettings(); }
};
loadSettings();
loadOverview();
loadGuilds();
</script>
</body>
</html>`;

    const loginPage = (error = ''): string => `<!doctype html>
<html lang="en" data-bs-theme="dark">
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
      ${error ? `<div class="alert alert-danger py-2">${error}</div>` : ''}
      <form method="post" action="/login">
        <label class="form-label" for="token">Hasło panelu</label>
        <input class="form-control mb-3" id="token" name="token" type="password" autofocus required />
        <button class="btn btn-primary w-100" type="submit">Zaloguj</button>
      </form>
    </div>
  </div>
</main>
</body>
</html>`;

    async function fetchHandler(req: Request): Promise<Response> {
        const url = new URL(req.url);
        if (url.pathname === '/assets/bootstrap.min.css') {
            return new Response(Bun.file(BOOTSTRAP_CSS), {
                headers: {
                    'content-type': 'text/css; charset=utf-8',
                    'cache-control': 'public, max-age=86400',
                },
            });
        }
        if (url.pathname === '/login') {
            if (req.method === 'GET') {
                if (checkAuth(req, options.token)) {
                    return Response.redirect(new URL('/', url).toString(), 302);
                }
                return new Response(loginPage(), {
                    headers: {
                        'content-type': 'text/html; charset=utf-8',
                        'cache-control': 'no-store',
                        'x-content-type-options': 'nosniff',
                        'x-frame-options': 'DENY',
                        'referrer-policy': 'no-referrer',
                    },
                });
            }
            if (req.method === 'POST') {
                const form = await req.formData();
                const submitted = String(form.get('token') ?? '');
                if (!options.token || submitted === options.token) {
                    return new Response(null, {
                        status: 302,
                        headers: {
                            location: '/',
                            'set-cookie': `admin_session=${encodeURIComponent(options.token ?? '')}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`,
                        },
                    });
                }
                return new Response(loginPage('Nieprawidłowe hasło'), {
                    status: 401,
                    headers: {
                        'content-type': 'text/html; charset=utf-8',
                        'cache-control': 'no-store',
                        'x-content-type-options': 'nosniff',
                        'x-frame-options': 'DENY',
                        'referrer-policy': 'no-referrer',
                    },
                });
            }
        }
        if (url.pathname === '/logout' && req.method === 'POST') {
            return new Response(null, {
                status: 302,
                headers: {
                    location: '/login',
                    'set-cookie': 'admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
                },
            });
        }
        if (url.pathname === '/' || url.pathname === '/index.html') {
            if (!checkAuth(req, options.token)) {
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
        return new Response('not found', { status: 404 });
    }

    return { fetch: fetchHandler };
}

export interface AdminServerOptions {
    port?: number;
    host?: string;
    token?: string;
    dbPath?: string;
}

export function startAdminServer(options: AdminServerOptions = {}): void {
    envVars.DISCORD_TOKEN ??= 'admin-panel-placeholder';
    envVars.CLIENT_ID ??= '000000000000000000';

    const token = options.token ?? envVars.ADMIN_TOKEN;
    const parsedPort = options.port ?? Number(envVars.ADMIN_PORT ?? 3000);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3000;
    const host = options.host ?? envVars.ADMIN_HOST ?? '127.0.0.1';
    const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (!loopback && !token) {
        throw new Error('ADMIN_TOKEN is required when ADMIN_HOST is not loopback');
    }
    if (!token) {
        console.warn('[admin] ADMIN_TOKEN is not set; panel is unauthenticated on loopback');
    }
    const dbPath = options.dbPath ?? envVars.ADMIN_DB_PATH ?? envVars.DATABASE_PATH ?? './invites.db';
    const db = createDb(dbPath);
    const app = createAdminApp(db, token ? { token } : {});
    Bun.serve({ port, hostname: host, fetch: app.fetch, maxRequestBodySize: 1_000_000 });
    console.log(`Admin panel listening on http://${host}:${port}`);
}

if (import.meta.main) {
    startAdminServer();
}
