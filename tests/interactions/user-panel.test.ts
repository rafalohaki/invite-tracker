import { describe, expect, it } from 'bun:test';
import { ComponentType } from 'discord.js';
import { buildUserPanelComponents } from '@/commands/panel.ts';
import { USER_PANEL_CUSTOM_ID, USER_PANEL_OPTIONS } from '@/interactions/user-panel.ts';

describe('user panel', () => {
    it('offers every user-facing section through one deterministic select menu', () => {
        const components = buildUserPanelComponents('Test Guild').map((component) => component.toJSON());
        const row = components[1];
        const menu = row?.components[0];
        expect(menu?.type).toBe(ComponentType.StringSelect);
        if (!menu || menu.type !== ComponentType.StringSelect) throw new Error('Expected a string select menu');
        expect(menu.custom_id).toBe(USER_PANEL_CUSTOM_ID);
        expect(menu.options.map((option) => option.value)).toEqual(USER_PANEL_OPTIONS.map((option) => option.value));
    });
});
