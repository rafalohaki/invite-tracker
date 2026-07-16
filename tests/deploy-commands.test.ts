import { describe, expect, it } from 'bun:test';
import { PermissionFlagsBits, Routes } from 'discord.js';
import {
    type CommandDeploymentTarget,
    commandDeploymentTarget,
    commandRoute,
    commandScope,
    deployCommands,
} from '@/deploy-commands.ts';

const EXPECTED_COMMANDS = ['invite', 'panel', 'admin'] as const;

describe('command deployment targeting', () => {
    it('uses global scope by default and an optional test guild when configured', () => {
        expect(commandDeploymentTarget(undefined)).toEqual({ kind: 'global' });
        expect(commandDeploymentTarget('')).toEqual({ kind: 'global' });
        expect(commandDeploymentTarget('guild-123')).toEqual({ kind: 'guild', guildId: 'guild-123' });
    });

    it('resolves global and guild routes without changing scope implicitly', () => {
        const global: CommandDeploymentTarget = { kind: 'global' };
        const guild: CommandDeploymentTarget = { kind: 'guild', guildId: 'guild-123' };

        expect(commandRoute('app-123', global)).toBe(Routes.applicationCommands('app-123'));
        expect(commandRoute('app-123', guild)).toBe(Routes.applicationGuildCommands('app-123', 'guild-123'));
        expect(commandScope(global)).toBe('GLOBAL');
        expect(commandScope(guild)).toBe('guild guild-123');
    });
});

describe('deployCommands', () => {
    it('rejects a real deployment without a token before making a request', async () => {
        await expect(
            deployCommands({
                clientId: 'app-123',
                target: { kind: 'global' },
            }),
        ).rejects.toThrow('Discord token is required');
    });

    it('replaces the complete guild payload in one REST put', async () => {
        const calls: Array<{ route: `/${string}`; body: readonly unknown[] }> = [];
        const target: CommandDeploymentTarget = { kind: 'guild', guildId: 'guild-123' };

        const result = await deployCommands({
            clientId: 'app-123',
            target,
            rest: {
                async put(route, options) {
                    calls.push({ route, body: options.body });
                    return options.body;
                },
            },
        });

        expect(calls).toHaveLength(1);
        expect(calls[0]?.route).toBe(Routes.applicationGuildCommands('app-123', 'guild-123'));
        expect(calls[0]?.body).toHaveLength(EXPECTED_COMMANDS.length);
        const body = calls[0]?.body;
        if (!body) throw new Error('Expected command payload');
        const admin = body.find(
            (command): command is { name: string; default_member_permissions: string } =>
                typeof command === 'object' &&
                command !== null &&
                'name' in command &&
                command.name === 'admin' &&
                'default_member_permissions' in command &&
                typeof command.default_member_permissions === 'string',
        );
        expect(admin?.default_member_permissions).toBe(String(PermissionFlagsBits.ManageGuild));
        expect(result).toEqual({
            count: EXPECTED_COMMANDS.length,
            names: [...EXPECTED_COMMANDS],
            scope: 'guild guild-123',
        });
    });
});
