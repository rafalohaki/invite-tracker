import { Events, MessageFlags, type RepliableInteraction } from 'discord.js';
import { t } from '@/i18n/translator.ts';
import {
    handleAdminButton,
    handleAdminModal,
    handleAdminRoleSelect,
    handleAdminStringSelect,
    handleAdminUserSelect,
} from '@/interactions/admin-panel.ts';
import { handleLeaderboardButton } from '@/interactions/handle-leaderboard-button.ts';
import { handleUserPanel, USER_PANEL_CUSTOM_ID } from '@/interactions/user-panel.ts';
import type { AppClient, AppContext } from '@/types/discord.ts';
import { logDebug, logError } from '@/utils/logger.ts';

async function replyComponentError(
    interaction: RepliableInteraction,
    logPrefix: string,
    area: string,
    error: unknown,
): Promise<void> {
    logError(`${logPrefix} ${area} failed:`, error);
    const content = t('general.error_command_execution');
    if (interaction.deferred && !interaction.replied) {
        await interaction.editReply({ content, components: [] }).catch(() => {});
    } else if (interaction.replied) {
        await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    } else {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
}

async function replyUnknownComponent(interaction: RepliableInteraction): Promise<void> {
    await interaction
        .reply({
            content: 'This control is no longer valid. Reopen `/panel` or `/admin`.',
            flags: MessageFlags.Ephemeral,
        })
        .catch(() => {});
}

export function registerInteractionCreate(client: AppClient, ctx: AppContext): void {
    client.on(Events.InteractionCreate, async (interaction) => {
        const logPrefix = `[Interaction][User:${interaction.user.id}][Guild:${interaction.guildId ?? 'N/A'}]`;

        // Button dispatcher — leaderboard pagination and admin-panel actions.
        if (interaction.isButton()) {
            try {
                if (interaction.customId.startsWith('lb:')) {
                    await handleLeaderboardButton(interaction, ctx);
                } else if (!(await handleAdminButton(interaction, ctx))) {
                    await replyUnknownComponent(interaction);
                }
            } catch (err) {
                await replyComponentError(interaction, logPrefix, 'button interaction', err);
            }
            return;
        }

        if (interaction.isStringSelectMenu()) {
            try {
                if (interaction.customId === USER_PANEL_CUSTOM_ID) {
                    await handleUserPanel(interaction, ctx);
                } else if (!(await handleAdminStringSelect(interaction, ctx))) {
                    await replyUnknownComponent(interaction);
                }
            } catch (err) {
                await replyComponentError(interaction, logPrefix, 'select-menu interaction', err);
            }
            return;
        }

        if (interaction.isUserSelectMenu()) {
            try {
                if (!(await handleAdminUserSelect(interaction, ctx))) {
                    await replyUnknownComponent(interaction);
                }
            } catch (err) {
                await replyComponentError(interaction, logPrefix, 'user-select interaction', err);
            }
            return;
        }

        if (interaction.isRoleSelectMenu()) {
            try {
                if (!(await handleAdminRoleSelect(interaction))) {
                    await replyUnknownComponent(interaction);
                }
            } catch (err) {
                await replyComponentError(interaction, logPrefix, 'role-select interaction', err);
            }
            return;
        }

        if (interaction.isModalSubmit()) {
            try {
                if (!(await handleAdminModal(interaction, ctx))) {
                    await replyUnknownComponent(interaction);
                }
            } catch (err) {
                await replyComponentError(interaction, logPrefix, 'modal interaction', err);
            }
            return;
        }

        // Autocomplete next (cheap, no defer).
        if (interaction.isAutocomplete()) {
            const command = client.commands.get(interaction.commandName);
            if (!command?.autocomplete) return;
            try {
                await command.autocomplete(interaction);
            } catch (err) {
                logError(`${logPrefix} autocomplete failed for /${interaction.commandName}:`, err);
            }
            return;
        }

        if (!interaction.isChatInputCommand()) return;

        const command = client.commands.get(interaction.commandName);
        if (!command) {
            logError(`${logPrefix} no command registered for /${interaction.commandName}`);
            await interaction
                .reply({ content: t('general.error_unknown_command'), flags: MessageFlags.Ephemeral })
                .catch(() => {});
            return;
        }

        try {
            logDebug(`${logPrefix} executing /${interaction.commandName}`);
            await command.execute(interaction);
        } catch (err) {
            logError(`${logPrefix} uncaught error in /${interaction.commandName}:`, err);
            const errorMessage = t('general.error_command_execution');
            try {
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp({ content: errorMessage, flags: MessageFlags.Ephemeral });
                } else {
                    await interaction.reply({ content: errorMessage, flags: MessageFlags.Ephemeral });
                }
            } catch (replyErr) {
                logError(`${logPrefix} failed to send error reply:`, replyErr);
            }
        }
    });
}
