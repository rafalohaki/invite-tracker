import { beforeEach, describe, expect, test } from 'bun:test';
import type { AdminApp } from '@/admin/server.ts';
import { createAdminApp } from '@/admin/server.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const G = '123456789012345678';
const ROLE = '123456789012345679';
const CHANNEL = '123456789012345680';

let sessionCookie = '';

async function login(app: AdminApp): Promise<string> {
    const response = await app.fetch(
        new Request('http://localhost/login', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: 'token=secret',
        }),
    );
    const cookie = response.headers.get('set-cookie') ?? '';
    return cookie.split(';')[0] ?? '';
}

function authed(url: string, init: RequestInit = {}): Request {
    return new Request(url, {
        ...init,
        headers: { cookie: sessionCookie, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
}

describe('admin event API', () => {
    let app: AdminApp;

    beforeEach(async () => {
        app = createAdminApp(createTestDb(), { token: 'secret' });
        sessionCookie = await login(app);
    });

    async function createEvent(body: Record<string, unknown>) {
        return app.fetch(
            authed(`http://localhost/api/guilds/${G}/events`, {
                method: 'POST',
                body: JSON.stringify({
                    name: 'Event',
                    type: 'contest',
                    startsAt: '2026-12-01T00:00:00.000Z',
                    endsAt: '2026-12-31T00:00:00.000Z',
                    ...body,
                }),
            }),
        );
    }

    test('requires auth for event routes', async () => {
        const res = await app.fetch(
            new Request(`http://localhost/api/guilds/${G}/events`, {
                headers: { cookie: 'admin_session=wrong' },
            }),
        );
        expect(res.status).toBe(401);
    });

    test('creates, lists, reads and patches scheduled events', async () => {
        const created = await createEvent({ topN: 3, rewardRoleId: ROLE, rewardBonusInvites: 2 });
        expect(created.status).toBe(201);
        const data = (await created.json()) as { event: { id: string; status: string } };
        expect(data.event.status).toBe('scheduled');

        const list = await app.fetch(authed(`http://localhost/api/guilds/${G}/events`));
        expect(list.status).toBe(200);
        expect(((await list.json()) as { events: unknown[] }).events).toHaveLength(1);

        const patch = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ name: 'Renamed' }),
            }),
        );
        expect(patch.status).toBe(200);
        expect(((await patch.json()) as { event: { name: string } }).event.name).toBe('Renamed');
    });

    test('rejects immutable type changes through PATCH', async () => {
        const created = await createEvent({ topN: 1 });
        const data = (await created.json()) as { event: { id: string } };
        const res = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ type: 'milestone' }),
            }),
        );
        expect(res.status).toBe(400);
    });

    test('rejects invalid event dates and missing reward criteria', async () => {
        const badDates = await createEvent({ endsAt: '2026-11-01T00:00:00.000Z', topN: 1 });
        expect(badDates.status).toBe(400);

        const noCriteria = await createEvent({ rewardRoleId: ROLE });
        expect(noCriteria.status).toBe(400);
    });

    test('starts due events, ends them and applies awards idempotently', async () => {
        const created = await createEvent({ topN: 1, rewardBonusInvites: 2 });
        const data = (await created.json()) as { event: { id: string } };
        const start = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/start`, { method: 'POST' }),
        );
        expect(start.status).toBe(200);

        const end = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/end`, { method: 'POST' }),
        );
        expect(end.status).toBe(200);

        const apply = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/apply-rewards`, {
                method: 'POST',
            }),
        );
        expect(apply.status).toBe(200);
        const second = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/apply-rewards`, {
                method: 'POST',
            }),
        );
        expect(second.status).toBe(200);
        const body = (await second.json()) as { awards: unknown[]; granted: unknown };
        expect(body.awards).toHaveLength(0);
        expect(body.granted).toBeNull();
    });

    test('accepts custom events without reward criteria', async () => {
        const created = await createEvent({ type: 'custom', rewardRoleId: ROLE, rewardBonusInvites: 2 });
        expect(created.status).toBe(201);
    });

    test('paginates events with limit, offset and hasMore', async () => {
        for (let i = 0; i < 3; i++) {
            const res = await createEvent({
                name: 'Event ' + i,
                topN: 1,
                startsAt: `2026-12-0${i + 1}T00:00:00.000Z`,
                endsAt: `2026-12-2${i}T00:00:00.000Z`,
            });
            expect(res.status).toBe(201);
        }

        const first = await app.fetch(authed(`http://localhost/api/guilds/${G}/events?limit=2`));
        expect(first.status).toBe(200);
        const firstBody = (await first.json()) as {
            events: unknown[];
            limit: number;
            offset: number;
            hasMore: boolean;
        };
        expect(firstBody).toMatchObject({ limit: 2, offset: 0, hasMore: true });
        expect(firstBody.events).toHaveLength(2);

        const second = await app.fetch(authed(`http://localhost/api/guilds/${G}/events?limit=2&offset=2`));
        const secondBody = (await second.json()) as {
            events: unknown[];
            limit: number;
            offset: number;
            hasMore: boolean;
        };
        expect(secondBody).toMatchObject({ limit: 2, offset: 2, hasMore: false });
        expect(secondBody.events).toHaveLength(1);
    });

    test('deactivates and deletes a series', async () => {
        const created = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/event-series`, {
                method: 'POST',
                body: JSON.stringify({
                    name: 'Monthly',
                    type: 'contest',
                    cadence: 'monthly',
                    dayOfMonth: 1,
                    durationDays: 7,
                    topN: 3,
                    rewardRoleId: ROLE,
                }),
            }),
        );
        expect(created.status).toBe(201);
        const { series } = (await created.json()) as { series: { id: string } };

        const deactivate = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/event-series/${series.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ active: false }),
            }),
        );
        expect(deactivate.status).toBe(200);
        const deactivated = (await deactivate.json()) as { series: { active: number } };
        expect(deactivated.series.active).toBe(0);

        const list = await app.fetch(authed(`http://localhost/api/guilds/${G}/event-series`));
        const listed = (await list.json()) as { series: Array<{ active: number }> };
        expect(listed.series[0]?.active).toBe(0);

        const removed = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/event-series/${series.id}`, { method: 'DELETE' }),
        );
        expect(removed.status).toBe(200);
        const empty = await app.fetch(authed(`http://localhost/api/guilds/${G}/event-series`));
        const emptied = (await empty.json()) as { series: unknown[] };
        expect(emptied.series).toHaveLength(0);
    });

    test('custom entries and leaderboard', async () => {
        const created = await createEvent({ type: 'custom', topN: 1 });
        const data = (await created.json()) as { event: { id: string } };
        const put = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/entries/${ROLE}`, {
                method: 'PUT',
                body: JSON.stringify({ score: 7, note: 'manual' }),
            }),
        );
        expect(put.status).toBe(200);

        const board = await app.fetch(authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/leaderboard`));
        const body = (await board.json()) as { entries: Array<{ rank: number; userId: string; score: number }> };
        expect(body.entries[0]).toMatchObject({ rank: 1, userId: ROLE, score: 7 });

        const removed = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/entries/${ROLE}`, { method: 'DELETE' }),
        );
        expect(removed.status).toBe(200);
        const after = await app.fetch(authed(`http://localhost/api/guilds/${G}/events/${data.event.id}/leaderboard`));
        const afterBody = (await after.json()) as { entries: unknown[] };
        expect(afterBody.entries).toHaveLength(0);
    });

    test('rejects series patch that breaks reward criteria', async () => {
        const created = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/event-series`, {
                method: 'POST',
                body: JSON.stringify({
                    name: 'Monthly',
                    type: 'contest',
                    cadence: 'monthly',
                    dayOfMonth: 1,
                    durationDays: 7,
                    topN: 3,
                    rewardRoleId: ROLE,
                }),
            }),
        );
        const body = (await created.json()) as { series: { id: string } };
        const res = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/event-series/${body.series.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ topN: null }),
            }),
        );
        expect(res.status).toBe(400);
    });

    test('creates a monthly series with the first event', async () => {
        const res = await app.fetch(
            authed(`http://localhost/api/guilds/${G}/event-series`, {
                method: 'POST',
                body: JSON.stringify({
                    name: 'Monthly',
                    type: 'milestone',
                    cadence: 'monthly',
                    dayOfMonth: 1,
                    durationDays: 28,
                    threshold: 2,
                    rewardRoleId: ROLE,
                    announceChannelId: CHANNEL,
                }),
            }),
        );
        expect(res.status).toBe(201);
        const body = (await res.json()) as { series: { id: string }; event: { seriesId: string } };
        expect(body.event.seriesId).toBe(body.series.id);
    });
});
