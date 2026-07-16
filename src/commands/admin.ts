import {
    ActionRowBuilder,
    ApplicationIntegrationType,
    ContainerBuilder,
    InteractionContextType,
    MessageFlags,
    PermissionFlagsBits,
    SeparatorSpacingSize,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
} from 'discord.js';
import { ADMIN_SECTION_CUSTOM_ID, ADMIN_SECTION_OPTIONS, ensureAdminAccess } from '@/interactions/admin-panel.ts';
import type { AppContext, Command } from '@/types/discord.ts';

export function buildAdminPanelComponents(guildName: string) {
    const container = new ContainerBuilder()
        .setAccentColor(0xed4245)
        .addTextDisplayComponents((text) => text.setContent(`## 🛡️ Admin panel — ${guildName}`))
        .addTextDisplayComponents((text) =>
            text.setContent('Configuration and invite-management tools grouped into focused sections.'),
        )
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents((text) =>
            text.setContent('Choose a section. Every action is private and permission-checked.'),
        );

    const menu = new StringSelectMenuBuilder()
        .setCustomId(ADMIN_SECTION_CUSTOM_ID)
        .setPlaceholder('Open an admin section…')
        .addOptions(ADMIN_SECTION_OPTIONS);

    return [container, new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)] as const;
}

export function buildAdminCommand(_ctx: AppContext): Command {
    return {
        data: new SlashCommandBuilder()
            .setName('admin')
            .setDescription('Open the invite-tracker administration panel.')
            .setContexts(InteractionContextType.Guild)
            .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
        async execute(interaction) {
            if (!(await ensureAdminAccess(interaction))) return;
            const { guild } = interaction;
            if (!guild) return;
            await interaction.reply({
                components: buildAdminPanelComponents(guild.name),
                flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
            });
        },
    };
}
