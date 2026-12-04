import { beforeEach, describe, expect, test } from 'bun:test';
import { createAdminApp } from '@/admin/server.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

describe('admin panel API', () => {
    let app: ReturnType<typeof createAdminApp>;

    beforeEach(() => {
        app = createAdminApp(createTestDb());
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
        expect(cookie).toContain('admin_session=secret');

        const api = await protectedApp.fetch(
            new Request('http://localhost/api/settings', { headers: { cookie: 'admin_session=secret' } }),
        );
        expect(api.status).toBe(200);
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
        const data = (await list.json()) as { settings: Array<{ key: string; value: string }> };
        expect(data.settings).toHaveLength(1);
        expect(data.settings[0]?.key).toBe('DISCORD_TOKEN');
        expect(data.settings[0]?.value.endsWith('oken')).toBe(true);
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
