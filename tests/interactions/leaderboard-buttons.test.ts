import { describe, expect, it } from 'bun:test';
import { type ActionRowBuilder, type ButtonBuilder, type ButtonInteraction, MessageFlags } from 'discord.js';
import { handleLeaderboardButton } from '@/interactions/handle-leaderboard-button.ts';
import { buildLeaderboardRow, parseLeaderboardCustomId } from '@/interactions/leaderboard-buttons.ts';
import type { AppContext } from '@/types/discord.ts';

const OWNER = '123456789012345678';
const OTHER = '987654321098765432';

function customIdOf(row: ActionRowBuilder<ButtonBuilder>, index: number): string {
    // biome-ignore lint/style/noNonNullAssertion: fixed-length row
    const component = row.components[index]!.toJSON();
    if (!('custom_id' in component)) throw new Error('expected a button component');
    return component.custom_id;
}

describe('parseLeaderboardCustomId', () => {
    it('parses a valid Next click for week period', () => {
        expect(parseLeaderboardCustomId(`lb:next:3:week:${OWNER}`)).toEqual({
            dir: 'next',
            page: 3,
            period: 'week',
            ownerId: OWNER,
        });
    });

    it('parses a valid Prev click for all-time', () => {
        expect(parseLeaderboardCustomId(`lb:prev:0:all:${OWNER}`)).toEqual({
            dir: 'prev',
            page: 0,
            period: 'all',
            ownerId: OWNER,
        });
    });

    it('parses legacy 4-part ids with a null ownerId', () => {
        expect(parseLeaderboardCustomId('lb:next:3:week')).toEqual({
            dir: 'next',
            page: 3,
            period: 'week',
            ownerId: null,
        });
    });

    it('parses public-board ids with an empty ownerId', () => {
        expect(parseLeaderboardCustomId('lb:next:3:week:')).toEqual({
            dir: 'next',
            page: 3,
            period: 'week',
            ownerId: '',
        });
    });

    it('clamps pages to 0..10000', () => {
        expect(parseLeaderboardCustomId(`lb:next:-5:all:${OWNER}`)?.page).toBe(0);
        expect(parseLeaderboardCustomId(`lb:next:999999:all:${OWNER}`)?.page).toBe(10_000);
    });

    it('rejects wrong namespace', () => {
        expect(parseLeaderboardCustomId(`xx:next:0:all:${OWNER}`)).toBeNull();
    });

    it('rejects unknown direction', () => {
        expect(parseLeaderboardCustomId(`lb:sideways:0:all:${OWNER}`)).toBeNull();
    });

    it('rejects unknown period', () => {
        expect(parseLeaderboardCustomId(`lb:next:0:year:${OWNER}`)).toBeNull();
    });

    it('rejects non-numeric page', () => {
        expect(parseLeaderboardCustomId(`lb:next:abc:all:${OWNER}`)).toBeNull();
    });

    it('rejects fractional pages', () => {
        expect(parseLeaderboardCustomId(`lb:next:1.5:all:${OWNER}`)).toBeNull();
    });

    it('rejects too few or too many parts', () => {
        expect(parseLeaderboardCustomId('lb:next:0')).toBeNull();
        expect(parseLeaderboardCustomId(`lb:next:0:all:${OWNER}:extra`)).toBeNull();
    });
});

describe('buildLeaderboardRow', () => {
    it('disables Previous on page 0', () => {
        const row = buildLeaderboardRow(0, true, 'all', OWNER);
        // biome-ignore lint/style/noNonNullAssertion: fixed-length row
        const prev = row.components[0]!.toJSON();
        expect(prev.disabled).toBe(true);
    });

    it('disables Next when !hasMore', () => {
        const row = buildLeaderboardRow(2, false, 'week', OWNER);
        // biome-ignore lint/style/noNonNullAssertion: fixed-length row
        const next = row.components[1]!.toJSON();
        expect(next.disabled).toBe(true);
    });

    it('enables both when page>0 and hasMore', () => {
        const row = buildLeaderboardRow(2, true, 'month', OWNER);
        // biome-ignore lint/style/noNonNullAssertion: fixed-length row
        const prev = row.components[0]!.toJSON();
        // biome-ignore lint/style/noNonNullAssertion: fixed-length row
        const next = row.components[1]!.toJSON();
        expect(prev.disabled).toBe(false);
        expect(next.disabled).toBe(false);
    });

    it('encodes page, period, and owner in customId', () => {
        const row = buildLeaderboardRow(5, true, 'week', OWNER);
        expect(customIdOf(row, 0)).toBe(`lb:prev:5:week:${OWNER}`);
        expect(customIdOf(row, 1)).toBe(`lb:next:5:week:${OWNER}`);
    });
});

interface FakeButtonInteraction {
    interaction: ButtonInteraction;
    replies: Array<{ content?: string; flags?: number }>;
    wasDeferred: () => boolean;
}

function makeButtonInteraction(opts: { customId: string; userId: string }): FakeButtonInteraction {
    const replies: Array<{ content?: string; flags?: number }> = [];
    let deferred = false;
    const interaction = {
        customId: opts.customId,
        guild: { id: 'g1' },
        user: { id: opts.userId },
        async reply(payload: { content?: string; flags?: number }) {
            replies.push(payload);
        },
        async deferUpdate() {
            deferred = true;
        },
        async editReply() {},
    } as unknown as ButtonInteraction;
    return { interaction, replies, wasDeferred: () => deferred };
}

describe('handleLeaderboardButton owner binding', () => {
    // The refusal path returns before touching ctx or rendering, so a bare cast is enough.
    const ctx = {} as AppContext;

    it('refuses a click from another user', async () => {
        const { interaction, replies, wasDeferred } = makeButtonInteraction({
            customId: `lb:next:1:week:${OWNER}`,
            userId: OTHER,
        });
        await handleLeaderboardButton(interaction, ctx);

        expect(replies).toHaveLength(1);
        expect(replies[0]?.content).toContain('another user');
        expect(replies[0]?.flags).toBe(MessageFlags.Ephemeral);
        expect(wasDeferred()).toBe(false);
    });

    it('does not refuse public boards (empty owner) or legacy ids (no owner)', async () => {
        // No refusal reply: the handler proceeds to deferUpdate and rendering.
        // Rendering with the bare ctx cast throws internally and is caught/logged.
        for (const customId of ['lb:next:1:week:', 'lb:next:1:week']) {
            const { interaction, replies, wasDeferred } = makeButtonInteraction({ customId, userId: OTHER });
            await handleLeaderboardButton(interaction, ctx);

            expect(replies).toHaveLength(0);
            expect(wasDeferred()).toBe(true);
        }
    });
});
