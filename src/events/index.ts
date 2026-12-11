import { Events } from 'discord.js';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logError, logWarn } from '@/utils/logger.ts';
import { registerGuildCreate } from './guild-create.ts';
import { registerGuildDelete } from './guild-delete.ts';
import { registerGuildMemberAdd } from './guild-member-add.ts';
import { registerGuildMemberRemove } from './guild-member-remove.ts';
import { registerInteractionCreate } from './interaction-create.ts';
import { registerInviteEvents } from './invite-events.ts';
import { type ReadyHandles, registerReady } from './ready.ts';

export function registerEvents(client: AppClient, ctx: AppContext): ReadyHandles {
    const handles: ReadyHandles = {
        cancelValidation: () => {},
        stopEventScheduler: async () => {},
        stopRankingScheduler: async () => {},
    };
    registerReady(client, ctx, handles);
    registerInteractionCreate(client, ctx);
    registerGuildCreate(client, ctx);
    registerGuildDelete(client, ctx);
    registerGuildMemberAdd(client, ctx);
    registerGuildMemberRemove(client, ctx);
    registerInviteEvents(client, ctx);

    client.on(Events.Warn, (warning) => logWarn('[Discord Client Warn]', warning));
    client.on(Events.Error, (error) => logError('[Discord Client Error]', error));

    return handles;
}
