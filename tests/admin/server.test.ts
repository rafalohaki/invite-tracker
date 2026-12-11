import { beforeEach, describe, expect, test } from 'bun:test';
import type { AdminApp } from '@/admin/server.ts';
import { createAdminApp } from '@/admin/server.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

async function login(app: AdminApp, token = 'secret'): Promise<string> {
    const response = await app.fetch(
        new Request('http://localhost/login', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: 'token=' + encodeURIComponent(token),
        }),
    );
    const cookie = response.headers.get('set-cookie') ?? '';
    return cookie.split(';')[0] ?? '';
}

describe('admin panel API', () => {
    let app: AdminApp;

    beforeEach(() => {
        app = createAdminApp(createTestDb(), { allowInsecure: true });
    });

    test('health does not require auth when no token is configured', async () => {
        const res = await app.fetch(new Request('http://localhost/api/health'));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, db: 'sqlite' });
    });

    test('rejects missing bearer token when configured', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const res = await protectedApp.fetch(new Request('http://localhost/api/settings'));
        expect(res.status).toBe(401);
    });

    test('accepts valid bearer token when configured', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const res = await protectedApp.fetch(
            new Request('http://localhost/api/settings', { headers: { authorization: 'Bearer secret' } }),
        );
        expect(res.status).toBe(200);
    });

    test('redirects HTML to login and accepts session cookie', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const root = await protectedApp.fetch(new Request('http://localhost/'));
        expect(root.status).toBe(302);
        expect(root.headers.get('location')).toBe('http://localhost/login');

        const login = await protectedApp.fetch(
            new Request('http://localhost/login', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: 'token=secret',
            }),
        );
        expect(login.status).toBe(302);
        const cookie = login.headers.get('set-cookie') ?? '';
        expect(cookie).toMatch(/admin_session=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
        expect(cookie).not.toContain('admin_session=secret');

        const api = await protectedApp.fetch(
            new Request('http://localhost/api/settings', { headers: { cookie: cookie.split(';')[0] ?? '' } }),
        );
        expect(api.status).toBe(200);
    });

    test('rejects the raw admin token as a session cookie', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const forged = await protectedApp.fetch(
            new Request('http://localhost/api/settings', { headers: { cookie: 'admin_session=secret' } }),
        );
        expect(forged.status).toBe(401);

        const bearer = await protectedApp.fetch(
            new Request('http://localhost/api/settings', { headers: { authorization: 'Bearer secret' } }),
        );
        expect(bearer.status).toBe(200);
    });

    test('requires a token unless allowInsecure is explicit', () => {
        expect(() => createAdminApp(createTestDb())).toThrow();
        expect(() => createAdminApp(createTestDb(), { allowInsecure: true })).not.toThrow();
    });

    test('rejects wrong login password', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const res = await protectedApp.fetch(
            new Request('http://localhost/login', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: 'token=wrong',
            }),
        );
        expect(res.status).toBe(401);
    });

    test('rate limits repeated bad logins', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        for (let i = 0; i < 10; i++) {
            const res = await protectedApp.fetch(
                new Request('http://localhost/login', {
                    method: 'POST',
                    headers: { 'content-type': 'application/x-www-form-urlencoded' },
                    body: 'token=wrong',
                }),
            );
            expect(res.status).toBe(401);
        }
        const blocked = await protectedApp.fetch(
            new Request('http://localhost/login', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: 'token=wrong',
            }),
        );
        expect(blocked.status).toBe(429);
    });

    test('settings CRUD round-trip', async () => {
        const put = await app.fetch(
            new Request('http://localhost/api/settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ key: 'DISCORD_TOKEN', value: 'super-secret-token' }),
            }),
        );
        expect(put.status).toBe(200);

        const list = await app.fetch(new Request('http://localhost/api/settings'));
        const data = (await list.json()) as { settings: Array<{ key: string; value: string; secret: boolean }> };
        expect(data.settings).toHaveLength(1);
        expect(data.settings[0]?.key).toBe('DISCORD_TOKEN');
        expect(data.settings[0]?.value).toBe('********');
        expect(data.settings[0]?.secret).toBe(true);
        expect(data.settings[0]?.value).not.toBe('super-secret-token');

        const del = await app.fetch(new Request('http://localhost/api/settings/DISCORD_TOKEN', { method: 'DELETE' }));
        expect(del.status).toBe(200);
    });

    test('rejects unknown setting key', async () => {
        const res = await app.fetch(
            new Request('http://localhost/api/settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ key: 'TYPO_KEY', value: 'x' }),
            }),
        );
        expect(res.status).toBe(400);
    });

    test('rejects invalid setting value', async () => {
        const res = await app.fetch(
            new Request('http://localhost/api/settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ key: 'LOG_LEVEL', value: 'LOUD' }),
            }),
        );
        expect(res.status).toBe(400);
    });

    test('label upsert, read, delete round-trip', async () => {
        const put = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ inviteCode: 'https://discord.gg/abc123', label: 'YouTube' }),
            }),
        );
        expect(put.status).toBe(200);

        const list = (await (
            await app.fetch(new Request('http://localhost/api/guilds/123456789012345678/labels'))
        ).json()) as { labels: Array<{ inviteCode: string; label: string }> };
        expect(list.labels.some((l) => l.inviteCode === 'abc123' && l.label === 'YouTube')).toBe(true);

        const bad = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ inviteCode: 'x', label: '' }),
            }),
        );
        expect(bad.status).toBe(400);

        const del = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels/abc123', { method: 'DELETE' }),
        );
        expect(del.status).toBe(200);

        const missing = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels/abc123', { method: 'DELETE' }),
        );
        expect(missing.status).toBe(404);
    });

    test('role reward add, duplicate conflict, delete', async () => {
        const add = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/role-rewards', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threshold: 5, roleId: '123456789012345679' }),
            }),
        );
        expect(add.status).toBe(201);

        const dup = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/role-rewards', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threshold: 5, roleId: '123456789012345680' }),
            }),
        );
        expect(dup.status).toBe(409);

        const del = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/role-rewards/5', { method: 'DELETE' }),
        );
        expect(del.status).toBe(200);
    });

    test('bonus adjust round-trip and validation', async () => {
        const plus = (await (
            await app.fetch(
                new Request('http://localhost/api/guilds/123456789012345678/bonus', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ userId: '123456789012345681', delta: 3 }),
                }),
            )
        ).json()) as { total: number };
        expect(plus.total).toBe(3);

        const minus = (await (
            await app.fetch(
                new Request('http://localhost/api/guilds/123456789012345678/bonus', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ userId: '123456789012345681', delta: -5 }),
                }),
            )
        ).json()) as { total: number };
        expect(minus.total).toBe(-2);

        const zero = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/bonus', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ userId: '123456789012345681', delta: 0 }),
            }),
        );
        expect(zero.status).toBe(400);
    });

    test('export csv endpoints', async () => {
        const lb = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/export?type=leaderboard&limit=10'),
        );
        expect(lb.status).toBe(200);
        expect(lb.headers.get('content-type')).toContain('text/csv');
        expect(lb.headers.get('content-disposition')).toContain('leaderboard.csv');
        const lbText = await lb.text();
        expect(lbText.split('\n')[0]?.trim()).toBe('rank,userId,inviteCode,joins,validated,bonus,total');

        const bad = await app.fetch(new Request('http://localhost/api/guilds/123456789012345678/export?type=nope'));
        expect(bad.status).toBe(400);
    });

    test('label validation rejects slash codes and bad delete codes', async () => {
        const slash = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ inviteCode: 'a/b', label: 'X' }),
            }),
        );
        expect(slash.status).toBe(400);

        const badDelete = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels/%20', { method: 'DELETE' }),
        );
        expect(badDelete.status).toBe(400);
    });

    test('reward delete rejects non-canonical threshold', async () => {
        const res = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/role-rewards/5.0', { method: 'DELETE' }),
        );
        expect(res.status).toBe(400);
    });

    test('protected write endpoints require auth', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const noAuth = await protectedApp.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ inviteCode: 'abc123', label: 'X' }),
            }),
        );
        expect(noAuth.status).toBe(401);

        const noAuthReward = await protectedApp.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/role-rewards', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threshold: 5, roleId: '123456789012345679' }),
            }),
        );
        expect(noAuthReward.status).toBe(401);

        const noAuthBonus = await protectedApp.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/bonus', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ userId: '123456789012345681', delta: 1 }),
            }),
        );
        expect(noAuthBonus.status).toBe(401);

        const noAuthExport = await protectedApp.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/export?type=leaderboard'),
        );
        expect(noAuthExport.status).toBe(401);
    });

    test('rejects malformed json and oversized limit clamp', async () => {
        const badJson = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/labels', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: '{bad',
            }),
        );
        expect(badJson.status).toBe(400);

        const lb = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/export?type=leaderboard&limit=99999'),
        );
        expect(lb.status).toBe(200);

        const joins = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678/export?type=joins&limit=10'),
        );
        expect(joins.status).toBe(200);
        expect(joins.headers.get('content-type')).toContain('text/csv');
        const joinsText = await joins.text();
        expect(joinsText.split('\n')[0]?.trim()).toBe(
            'inviteeId,inviterId,inviteCode,status,joinedAt,validatedAt,leftAt',
        );
    });

    test('rejects out-of-range bonus delta', async () => {
        for (const delta of [10001, -10001]) {
            const res = await app.fetch(
                new Request('http://localhost/api/guilds/123456789012345678/bonus', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ userId: '123456789012345681', delta }),
                }),
            );
            expect(res.status).toBe(400);
        }
    });

    test('logout clears the cookie and invalidates the session', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const cookieHeader = await login(protectedApp);
        const before = await protectedApp.fetch(
            new Request('http://localhost/api/settings', { headers: { cookie: cookieHeader } }),
        );
        expect(before.status).toBe(200);

        const crossOrigin = await protectedApp.fetch(
            new Request('http://localhost/logout', {
                method: 'POST',
                headers: { cookie: cookieHeader, origin: 'https://evil.example' },
            }),
        );
        expect(crossOrigin.status).toBe(403);

        const res = await protectedApp.fetch(
            new Request('http://localhost/logout', { method: 'POST', headers: { cookie: cookieHeader } }),
        );
        expect(res.status).toBe(302);
        expect(res.headers.get('set-cookie') ?? '').toContain('Max-Age=0');

        const after = await protectedApp.fetch(
            new Request('http://localhost/api/settings', { headers: { cookie: cookieHeader } }),
        );
        expect(after.status).toBe(401);
    });

    test('bearer brute force is rate limited', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        let last = 200;
        for (let i = 0; i < 25; i++) {
            const res = await protectedApp.fetch(
                new Request('http://localhost/api/settings', {
                    headers: { authorization: 'Bearer wrong' },
                }),
            );
            last = res.status;
            if (last === 429) break;
        }
        expect(last).toBe(429);
    });

    test('bonus total has no upper cap', async () => {
        for (let i = 0; i < 2; i++) {
            const res = await app.fetch(
                new Request('http://localhost/api/guilds/123456789012345678/bonus', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ userId: '123456789012345682', delta: 10000 }),
                }),
            );
            expect(res.status).toBe(200);
        }
        const get = (await (
            await app.fetch(new Request('http://localhost/api/guilds/123456789012345678/bonus/123456789012345682'))
        ).json()) as { total: number };
        expect(get.total).toBe(20000);
    });

    test('session cookie flags', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const login = await protectedApp.fetch(
            new Request('http://localhost/login', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: 'token=secret',
            }),
        );
        const cookie = login.headers.get('set-cookie') ?? '';
        expect(cookie).toContain('HttpOnly');
        expect(cookie).toContain('SameSite=Strict');
        expect(cookie).toContain('Path=/');
        expect(cookie).toContain('Max-Age=86400');
        expect(cookie).not.toContain('Secure');

        const secureLogin = await protectedApp.fetch(
            new Request('https://localhost/login', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: 'token=secret',
            }),
        );
        expect(secureLogin.headers.get('set-cookie') ?? '').toContain('Secure');
    });

    test('CSRF origin and content-type guard', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const cookieHeader = await login(protectedApp);
        const body = JSON.stringify({ key: 'LOG_LEVEL', value: 'INFO' });
        const evil = await protectedApp.fetch(
            new Request('http://localhost/api/settings', {
                method: 'PUT',
                headers: {
                    cookie: cookieHeader,
                    origin: 'https://evil.example',
                    'content-type': 'application/json',
                },
                body,
            }),
        );
        expect(evil.status).toBe(403);

        const same = await protectedApp.fetch(
            new Request('http://localhost/api/settings', {
                method: 'PUT',
                headers: {
                    cookie: cookieHeader,
                    origin: 'https://localhost',
                    'content-type': 'application/json',
                },
                body,
            }),
        );
        expect(same.status).toBe(200);

        const textPlain = await protectedApp.fetch(
            new Request('http://localhost/api/settings', {
                method: 'PUT',
                headers: { cookie: cookieHeader, 'content-type': 'text/plain' },
                body,
            }),
        );
        expect(textPlain.status).toBe(415);
    });

    test('health reports DB failure', async () => {
        const db = createTestDb();
        const healthApp = createAdminApp(db, { allowInsecure: true });
        db.close();
        const res = await healthApp.fetch(new Request('http://localhost/api/health'));
        expect(res.status).toBe(503);
        expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
    });

    test('protected GET routes require auth', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const paths = [
            '/api/health',
            '/api/overview',
            '/api/settings',
            '/api/guilds',
            '/api/guilds/123456789012345678',
            '/api/guilds/123456789012345678/labels',
            '/api/guilds/123456789012345678/bonus/123456789012345681',
        ];
        for (const path of paths) {
            const res = await protectedApp.fetch(new Request(`http://localhost${path}`));
            expect(res.status).toBe(401);
        }
    });

    test('login rejects cross-origin posts but allows TLS proxy origin', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const evil = await protectedApp.fetch(
            new Request('http://localhost/login', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' },
                body: 'token=secret',
            }),
        );
        expect(evil.status).toBe(403);

        const proxied = await protectedApp.fetch(
            new Request('http://localhost/login', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://localhost' },
                body: 'token=secret',
            }),
        );
        expect(proxied.status).toBe(302);
    });

    test('accepts pl locale in guild config', async () => {
        const res = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ locale: 'pl' }),
            }),
        );
        expect(res.status).toBe(200);
        const data = (await res.json()) as { config: { locale: string } };
        expect(data.config.locale).toBe('pl');
    });

    test('warns when the ranking channel cannot be updated without a client', async () => {
        const res = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ranking_channel_id: '123456789012345680' }),
            }),
        );
        expect(res.status).toBe(200);
        const data = (await res.json()) as { config: { ranking_channel_id: string | null }; rankingWarning?: string };
        expect(data.config.ranking_channel_id).toBe('123456789012345680');
        expect(data.rankingWarning).toContain('Bot nie jest podłączony');
    });

    test('CSV leaderboard includes bonus-only users, hides non-positive totals and orders by total', async () => {
        const db = createTestDb();
        const g = '123456789012345678';
        const [bonusOnly, best, tie] = ['111111111111111111', '222222222222222222', '333333333333333333'];
        const hidden = '444444444444444444';
        const join = db.prepare(
            'INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, status) VALUES (?, ?, ?, ?, ?)',
        );
        join.run(g, '911111111111111111', best, 'best', 'validated');
        join.run(g, '922222222222222222', best, 'best', 'validated');
        join.run(g, '933333333333333333', tie, 'tie', 'validated');
        join.run(g, '944444444444444444', hidden, 'hidden', 'validated');
        db.prepare('INSERT INTO BonusInvites (guildId, userId, amount) VALUES (?, ?, ?)').run(g, bonusOnly, 5);
        db.prepare('INSERT INTO BonusInvites (guildId, userId, amount) VALUES (?, ?, ?)').run(g, tie, 1);
        db.prepare('INSERT INTO BonusInvites (guildId, userId, amount) VALUES (?, ?, ?)').run(g, hidden, -2);
        const code = db.prepare('INSERT INTO UserInvites (userId, guildId, inviteCode) VALUES (?, ?, ?)');
        code.run(best, g, 'best');
        code.run(tie, g, 'tie');
        code.run(hidden, g, 'hidden');

        const csvApp = createAdminApp(db, { allowInsecure: true });
        const res = await csvApp.fetch(new Request(`http://localhost/api/guilds/${g}/export?type=leaderboard`));
        expect(res.status).toBe(200);
        const lines = (await res.text())
            .trim()
            .split('\n')
            .map((line) => line.trim());

        expect(lines[0]).toBe('rank,userId,inviteCode,joins,validated,bonus,total');
        expect(lines[1]).toStartWith(`1,${bonusOnly},,0,0,5,5`);
        expect(lines[2]).toStartWith(`2,${best},best,2,2,0,2`);
        expect(lines[3]).toStartWith(`3,${tie},tie,1,1,1,2`);
        expect(lines.join('\n')).not.toContain(hidden);
    });

    test('CSV joins order ties by id descending', async () => {
        const db = createTestDb();
        const g = '123456789012345678';
        const insert = db.prepare(
            'INSERT INTO TrackedJoins (guildId, inviteeId, inviterId, inviteCodeUsed, joinTimestamp, status) VALUES (?, ?, ?, ?, ?, ?)',
        );
        insert.run(g, '911111111111111111', '311111111111111111', 'a', '2026-01-01T00:00:00.000Z', 'pending');
        insert.run(g, '922222222222222222', '311111111111111111', 'a', '2026-01-01T00:00:00.000Z', 'pending');

        const csvApp = createAdminApp(db, { allowInsecure: true });
        const res = await csvApp.fetch(new Request(`http://localhost/api/guilds/${g}/export?type=joins`));
        const lines = (await res.text())
            .trim()
            .split('\n')
            .map((line) => line.trim());
        expect(lines[1]).toStartWith('922222222222222222');
        expect(lines[2]).toStartWith('911111111111111111');
    });

    test('serves Bootstrap JS bundle', async () => {
        const res = await app.fetch(new Request('http://localhost/assets/bootstrap.bundle.min.js'));
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('javascript');
    });

    test('settings page exposes known key picker', async () => {
        const protectedApp = createAdminApp(createTestDb(), { token: 'secret' });
        const res = await protectedApp.fetch(
            new Request('http://localhost/', { headers: { authorization: 'Bearer secret' } }),
        );
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(html).toContain('id="settingKey"');
        expect(html).toContain('DISCORD_TOKEN — Discord bot token');
        expect(html).toContain('CLIENT_ID — Discord application ID');
        expect(html).toContain('id="events"');
        expect(html).toContain('id="eventDialog"');
        expect(html).toContain('id="eventForm"');
        expect(html).toContain('id="eventsList"');
        expect(html).toContain('id="seriesList"');
        expect(html).toContain('id="toastContainer"');
        expect(html).toContain('id="themeToggle"');
        expect(html).toContain('id="sectionNav"');
        expect(html).toContain('id="currentGuildBannerValue"');
        expect(html).toContain('0 = natychmiastowa walidacja');
        expect(html).toContain('0 = wyłączony');
        expect(html).toContain('zastosuje się po restarcie bota');
        expect(html).toContain('const SNOWFLAKE = /^\\d{17,20}$/;');
        expect(html).not.toContain('const SNOWFLAKE = /^d{17,20}$/;');
    });

    test('creates, reads, partially updates and deletes guild config', async () => {
        const create = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ validation_period_days: 10, locale: 'en' }),
            }),
        );
        expect(create.status).toBe(200);

        const update = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ welcome_template: 'Welcome {user}' }),
            }),
        );
        expect(update.status).toBe(200);

        const read = await app.fetch(new Request('http://localhost/api/guilds/123456789012345678'));
        const data = (await read.json()) as {
            config: { validation_period_days: number; welcome_template: string };
        };
        expect(data.config.validation_period_days).toBe(10);
        expect(data.config.welcome_template).toBe('Welcome {user}');

        const resetNumeric = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ validation_period_days: null }),
            }),
        );
        expect(resetNumeric.status).toBe(200);
        const afterReset = (await (
            await app.fetch(new Request('http://localhost/api/guilds/123456789012345678'))
        ).json()) as { config: { validation_period_days: number } };
        expect(afterReset.config.validation_period_days).toBe(7);

        const del = await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678', { method: 'DELETE' }),
        );
        expect(del.status).toBe(200);
    });

    test('overview returns counts and guild list includes configured guild', async () => {
        await app.fetch(
            new Request('http://localhost/api/guilds/123456789012345678', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ validation_period_days: 10 }),
            }),
        );

        const overviewRes = await app.fetch(new Request('http://localhost/api/overview'));
        const overview = (await overviewRes.json()) as { counts: { invites: number; settings: number } };
        expect(overview.counts.invites).toBe(0);
        expect(overview.counts.settings).toBe(0);

        const guildsRes = await app.fetch(new Request('http://localhost/api/guilds'));
        const guilds = (await guildsRes.json()) as { guilds: string[] };
        expect(guilds.guilds).toContain('123456789012345678');
    });

    test('rejects invalid guild id', async () => {
        const res = await app.fetch(new Request('http://localhost/api/guilds/not-a-guild/overview'));
        expect(res.status).toBe(400);
    });
});
