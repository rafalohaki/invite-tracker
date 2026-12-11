import { describe, expect, test } from 'bun:test';
import {
    type AutocompleteInteraction,
    type ChatInputCommandInteraction,
    MessageFlags,
    PermissionFlagsBits,
    type Permissions,
} from 'discord.js';
import { buildBonusCommand } from '@/commands/bonus.ts';
import { buildConfigCommand } from '@/commands/config.ts';
import { buildExportCommand } from '@/commands/export.ts';
import { buildInviteLabelsCommand } from '@/commands/invite-labels.ts';
import { buildPanelCommand } from '@/commands/panel.ts';
import { buildRoleRewardsCommand } from '@/commands/role-rewards.ts';
import { createRepositories } from '@/db/repositories/index.ts';
import { t } from '@/i18n/translator.ts';
import type { AppContext, Command } from '@/types/discord.ts';
import { createTestDb } from '../helpers/in-memory-db.ts';

const adminPerms = {
    has: (flag: bigint) => flag === PermissionFlagsBits.ManageGuild,
} as unknown as Permissions;
const plainPerms = { has: () => false } as unknown as Permissions;

function makeCtx(): AppContext {
    const db = createTestDb();
    return { db, repos: createRepositories(db) };
}

function makeDeniedInteraction(memberPermissions: Permissions | null) {
    const replies: Array<{ content?: string; flags?: number }> = [];
    let deferred = false;
    const interaction = {
        guild: { id: 'g1', name: 'Test Guild' },
        user: { id: 'u1', username: 'user' },
        memberPermissions,
        options: {
            getSubcommand(): string {
                throw new Error('permission gate must run before option parsing');
            },
        },
        async reply(payload: { content?: string; flags?: number }) {
            replies.push(payload);
        },
        async deferReply() {
            deferred = true;
        },
    } as unknown as ChatInputCommandInteraction;
    return { interaction, replies, wasDeferred: () => deferred };
}

const ADMIN_COMMANDS: Array<[string, (ctx: AppContext) => Command]> = [
    ['bonus', buildBonusCommand],
    ['config', buildConfigCommand],
    ['export', buildExportCommand],
    ['invite-labels', buildInviteLabelsCommand],
    ['panel', buildPanelCommand],
    ['role-rewards', buildRoleRewardsCommand],
];

describe('admin commands enforce ManageGuild at runtime', () => {
    for (const [name, build] of ADMIN_COMMANDS) {
        test(`${name} refuses a member without ManageGuild`, async () => {
            const command = build(makeCtx());
            const { interaction, replies, wasDeferred } = makeDeniedInteraction(plainPerms);

            await command.execute(interaction);

            expect(replies).toHaveLength(1);
            expect(replies[0]?.content).toBe(t('check.error_permission_admin'));
            expect((replies[0]?.flags ?? 0) & MessageFlags.Ephemeral).toBeTruthy();
            expect(wasDeferred()).toBe(false);
        });
    }

    test('config autocomplete returns no choices without ManageGuild', async () => {
        const command = buildConfigCommand(makeCtx());
        const responses: unknown[][] = [];
        const interaction = {
            memberPermissions: null,
            options: {
                getFocused(): string {
                    throw new Error('permission gate must run before option parsing');
                },
            },
            async respond(choices: unknown[]) {
                responses.push(choices);
            },
        } as unknown as AutocompleteInteraction;

        await command.autocomplete?.(interaction);

        expect(responses).toEqual([[]]);
    });
});

describe('config accepts zero-day windows', () => {
    function makeSetInteraction(key: string, value: string) {
        const replies: Array<{ content?: string; flags?: number }> = [];
        const interaction = {
            guild: { id: 'g1', name: 'Test Guild' },
            user: { id: 'u1' },
            memberPermissions: adminPerms,
            options: {
                getSubcommand: () => 'set',
                getString: (name: string) => (name === 'key' ? key : value),
            },
            async reply(payload: { content?: string; flags?: number }) {
                replies.push(payload);
            },
        } as unknown as ChatInputCommandInteraction;
        return { interaction, replies };
    }

    for (const key of ['validation_period_days', 'anti_cheat_window_days']) {
        test(`${key}=0 is accepted`, async () => {
            const command = buildConfigCommand(makeCtx());
            const { interaction, replies } = makeSetInteraction(key, '0');

            await command.execute(interaction);

            expect(replies).toHaveLength(1);
            expect(replies[0]?.content).toBe(`\`${key}\` set successfully.`);
        });
    }
});
