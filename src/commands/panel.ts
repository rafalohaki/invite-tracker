import {
    ActionRowBuilder,
    ApplicationIntegrationType,
    ContainerBuilder,
    InteractionContextType,
    MessageFlags,
    SeparatorSpacingSize,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
} from 'discord.js';
import { USER_PANEL_CUSTOM_ID, USER_PANEL_OPTIONS } from '@/interactions/user-panel.ts';
import type { AppContext, Command } from '@/types/discord.ts';

export function buildUserPanelComponents(guildName: string) {
    const container = new ContainerBuilder()
        .setAccentColor(0x5865f2)
        .addTextDisplayComponents((text) => text.setContent(`## 👤 Invite panel — ${guildName}`))
        .addTextDisplayComponents((text) =>
            text.setContent(
                'Everything about your invitations in one place. Use `/invite` when you only need your link.',
            ),
        )
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents((text) => text.setContent('Choose what you want to see below.'));

    const menu = new StringSelectMenuBuilder()
        .setCustomId(USER_PANEL_CUSTOM_ID)
        .setPlaceholder('Open a section…')
        .addOptions(USER_PANEL_OPTIONS);

    return [container, new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] as const;
}

export function buildPanelCommand(_ctx: AppContext): Command {
    return {
        data: new SlashCommandBuilder()
            .setName('panel')
            .setDescription('Open your invite dashboard.')
            .setContexts(InteractionContextType.Guild)
            .setIntegrationTypes(ApplicationIntegrationType.GuildInstall),
        async execute(interaction) {
            if (!interaction.guild) {
                await interaction.reply({
                    content: 'This command can only be used in a server.',
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }

            await interaction.reply({
                components: buildUserPanelComponents(interaction.guild.name),
                flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
            });
        },
    };
}
