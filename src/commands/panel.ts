import {
    ActionRowBuilder,
    ApplicationIntegrationType,
    ButtonBuilder,
    ButtonStyle,
    type ChatInputCommandInteraction,
    InteractionContextType,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder,
} from 'discord.js';
import { env } from '@/config/env.ts';
import { t } from '@/i18n/translator.ts';
import type { AppContext, Command } from '@/types/discord.ts';
import { logError } from '@/utils/logger.ts';
import { hasManageGuildInteraction } from '@/utils/permissions.ts';

export function buildPanelCommand(ctx: AppContext): Command {
    return {
        data: new SlashCommandBuilder()
            .setName('panel')
            .setDescription('Link do panelu administracyjnego Invite Trackera.')
            .setContexts(InteractionContextType.Guild)
            .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
        async execute(interaction: ChatInputCommandInteraction) {
            const guild = interaction.guild;
            if (!guild) {
                await interaction.reply({
                    content: t('general.error_guild_only'),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            if (!hasManageGuildInteraction(interaction)) {
                await interaction.reply({
                    content: t('check.error_permission_admin', {}, ctx.repos.guildConfig.getLocale(guild.id)),
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            const prefix = `[PanelCmd][Guild:${guild.id}][User:${interaction.user.id}]`;
            const url = env.ADMIN_PUBLIC_URL ?? 'http://localhost:3000';
            const locale = ctx.repos.guildConfig.getLocale(guild.id);
            try {
                const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder()
                        .setLabel(t('panel.open_button', {}, locale))
                        .setStyle(ButtonStyle.Link)
                        .setURL(url),
                );
                await interaction.reply({
                    content: t('panel.message', { url }, locale),
                    components: [row],
                    flags: MessageFlags.Ephemeral,
                });
            } catch (err) {
                logError(`${prefix} failed to send panel link:`, err);
            }
        },
    };
}
