import type { AppContext, Command } from '@/types/discord.ts';
import { buildAdminCommand } from './admin.ts';
import { buildInviteCommand } from './invite.ts';
import { buildPanelCommand } from './panel.ts';

export function buildCommands(ctx: AppContext): Command[] {
    return [buildInviteCommand(ctx), buildPanelCommand(ctx), buildAdminCommand(ctx)];
}
