import { describe, expect, it } from 'bun:test';
import { ComponentType } from 'discord.js';
import { buildAdminPanelComponents } from '@/commands/admin.ts';
import { ADMIN_SECTION_CUSTOM_ID, ADMIN_SECTION_OPTIONS } from '@/interactions/admin-panel.ts';

describe('admin panel', () => {
    it('groups administration into five deterministic sections', () => {
        const components = buildAdminPanelComponents('Test Guild').map((component) => component.toJSON());
        const menu = components[1]?.components[0];
        expect(menu?.type).toBe(ComponentType.StringSelect);
        if (!menu || menu.type !== ComponentType.StringSelect) throw new Error('Expected a string select menu');
        expect(menu.custom_id).toBe(ADMIN_SECTION_CUSTOM_ID);
        expect(menu.options.map((option) => option.value)).toEqual(ADMIN_SECTION_OPTIONS.map((option) => option.value));
    });
});
