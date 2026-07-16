import {
    ActionRowBuilder,
    type APISelectMenuOption,
    AttachmentBuilder,
    ButtonBuilder,
    type ButtonInteraction,
    ButtonStyle,
    type ChatInputCommandInteraction,
    ContainerBuilder,
    MessageFlags,
    ModalBuilder,
    type ModalSubmitInteraction,
    RoleSelectMenuBuilder,
    type RoleSelectMenuInteraction,
    SeparatorSpacingSize,
    StringSelectMenuBuilder,
    type StringSelectMenuInteraction,
    TextInputBuilder,
    TextInputStyle,
    UserSelectMenuBuilder,
    type UserSelectMenuInteraction,
} from 'discord.js';
import { z } from 'zod';
import { EMBED_COLORS } from '@/config/constants.ts';
import { CONFIG_KEYS, type ConfigKey } from '@/db/repositories/guild-config.ts';
import { t } from '@/i18n/translator.ts';
import { assignEligibleRoles } from '@/services/role-rewards.ts';
import type { AppContext } from '@/types/discord.ts';
import { toCsv } from '@/utils/csv.ts';
import { isUnknownInvite } from '@/utils/discord-errors.ts';
import { fetchMembersBatch } from '@/utils/discord-members.ts';
import { getErrorMessage } from '@/utils/errors.ts';
import { normalizeInviteCode } from '@/utils/invite-code.ts';
import { logInfo } from '@/utils/logger.ts';
import { canAssignRole, hasManageGuildPermission } from '@/utils/permissions.ts';

export const ADMIN_SECTION_CUSTOM_ID = 'admin:section';
const ADMIN_CONFIG_KEY_ID = 'admin:config:key';
const ADMIN_INSPECT_USER_ID = 'admin:member:inspect';
const ADMIN_BONUS_USER_ID = 'admin:member:bonus';
const ADMIN_REWARD_ROLE_ID = 'admin:reward:add-role';
const ADMIN_REWARD_REMOVE_ID = 'admin:reward:remove';
const ADMIN_LABEL_ADD_ID = 'admin:label:add:none';
const ADMIN_LABEL_ROLE_ID = 'admin:label:add-role';
const ADMIN_LABEL_REMOVE_ID = 'admin:label:remove';
const ADMIN_EXPORT_LEADERBOARD_ID = 'admin:export:leaderboard';
const ADMIN_EXPORT_JOINS_ID = 'admin:export:joins';
const MAX_SELECT_OPTIONS = 25;
const MAX_BONUS_ADJUSTMENT = 10_000;
const LEADERBOARD_EXPORT_LIMIT = 1000;
const JOINS_EXPORT_LIMIT = 5000;
const SNOWFLAKE = /^\d{17,20}$/;

type AdminInteraction =
    | ChatInputCommandInteraction
    | StringSelectMenuInteraction
    | UserSelectMenuInteraction
    | RoleSelectMenuInteraction
    | ButtonInteraction
    | ModalSubmitInteraction;

export const ADMIN_SECTION_OPTIONS = [
    {
        label: 'Configuration',
        value: 'config',
        description: 'Validation, channels, locale and protection',
        emoji: { name: '⚙️' },
    },
    {
        label: 'Members & bonuses',
        value: 'members',
        description: 'Inspect users and adjust bonus invites',
        emoji: { name: '👥' },
    },
    {
        label: 'Role rewards',
        value: 'rewards',
        description: 'Automatic roles for invite thresholds',
        emoji: { name: '🎁' },
    },
    {
        label: 'Invite labels',
        value: 'labels',
        description: 'Sources and optional automatic roles',
        emoji: { name: '🏷️' },
    },
    {
        label: 'Export data',
        value: 'export',
        description: 'Download leaderboard or join history CSV',
        emoji: { name: '📤' },
    },
] satisfies APISelectMenuOption[];

const CONFIG_VALUE_SCHEMAS = {
    validation_period_days: z.coerce.number().int().min(1).max(365),
    welcome_channel_id: z.string().regex(SNOWFLAKE, 'must be a valid Discord channel ID'),
    welcome_template: z.string().min(1).max(1000),
    locale: z.enum(['en', 'custom']),
    anti_cheat_window_days: z.coerce.number().int().min(1).max(365),
    min_account_age_days: z.coerce.number().int().min(0).max(365),
    log_channel_id: z.string().regex(SNOWFLAKE, 'must be a valid Discord channel ID'),
} satisfies Record<ConfigKey, z.ZodType>;

function isConfigKey(value: string): value is ConfigKey {
    return (CONFIG_KEYS as readonly string[]).includes(value);
}

export async function ensureAdminAccess(interaction: AdminInteraction): Promise<boolean> {
    if (!interaction.guild) {
        await interaction.reply({
            content: 'This action can only be used in a server.',
            flags: MessageFlags.Ephemeral,
        });
        return false;
    }
    if (!hasManageGuildPermission(interaction.memberPermissions)) {
        await interaction.reply({
            content: t('general.error_manage_guild_required'),
            flags: MessageFlags.Ephemeral,
        });
        return false;
    }
    return true;
}

function adminContainer(
    title: string,
    description: string,
    accentColor: number = EMBED_COLORS.config,
): ContainerBuilder {
    return new ContainerBuilder()
        .setAccentColor(accentColor)
        .addTextDisplayComponents((text) => text.setContent(`## ${title}`))
        .addTextDisplayComponents((text) => text.setContent(description))
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small));
}

async function showConfig(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    const config = ctx.repos.guildConfig.getOrDefault(guild.id);
    const container = adminContainer(
        '⚙️ Configuration',
        'Select a setting to change it. Submit an empty value to reset it.',
    )
        .addTextDisplayComponents((text) =>
            text.setContent(`**Validation period** \`${config.validation_period_days} days\``),
        )
        .addTextDisplayComponents((text) =>
            text.setContent(`**Anti-cheat window** \`${config.anti_cheat_window_days} days\``),
        )
        .addTextDisplayComponents((text) =>
            text.setContent(`**Minimum account age** \`${config.min_account_age_days} days\``),
        )
        .addTextDisplayComponents((text) => text.setContent(`**Locale** \`${config.locale}\``))
        .addTextDisplayComponents((text) =>
            text.setContent(
                `**Welcome channel** ${config.welcome_channel_id ? `<#${config.welcome_channel_id}>` : '_(unset)_'}`,
            ),
        )
        .addTextDisplayComponents((text) =>
            text.setContent(`**Log channel** ${config.log_channel_id ? `<#${config.log_channel_id}>` : '_(unset)_'}`),
        )
        .addTextDisplayComponents((text) =>
            text.setContent(
                `**Welcome template** ${config.welcome_template ? `\`${config.welcome_template.slice(0, 200)}\`` : '_(unset)_'}`,
            ),
        );
    const menu = new StringSelectMenuBuilder()
        .setCustomId(ADMIN_CONFIG_KEY_ID)
        .setPlaceholder('Choose a setting to edit…')
        .addOptions(CONFIG_KEYS.map((key) => ({ label: key, value: key })));
    await interaction.reply({
        components: [container, new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    });
}

async function showMembers(interaction: StringSelectMenuInteraction): Promise<void> {
    const container = adminContainer(
        '👥 Members & bonuses',
        'Inspect complete invite information or choose a member to view/change their bonus balance.',
        EMBED_COLORS.check,
    );
    const inspect = new UserSelectMenuBuilder()
        .setCustomId(ADMIN_INSPECT_USER_ID)
        .setPlaceholder('Inspect a member…')
        .setMinValues(1)
        .setMaxValues(1);
    const bonus = new UserSelectMenuBuilder()
        .setCustomId(ADMIN_BONUS_USER_ID)
        .setPlaceholder('View or adjust bonus invites…')
        .setMinValues(1)
        .setMaxValues(1);
    await interaction.reply({
        components: [
            container,
            new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(inspect),
            new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(bonus),
        ],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    });
}

async function showRewards(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    const rewards = ctx.repos.roleRewards.listForGuild(guild.id);
    const container = adminContainer(
        '🎁 Role rewards',
        'Select a role to add a threshold reward, or remove an existing one.',
        EMBED_COLORS.roleRewards,
    );
    if (rewards.length === 0) {
        container.addTextDisplayComponents((text) => text.setContent('No role rewards configured.'));
    } else {
        for (const reward of rewards.slice(0, MAX_SELECT_OPTIONS)) {
            container.addTextDisplayComponents((text) =>
                text.setContent(`**\`${reward.threshold}\`** validated invites → <@&${reward.roleId}>`),
            );
        }
    }
    const addRole = new RoleSelectMenuBuilder()
        .setCustomId(ADMIN_REWARD_ROLE_ID)
        .setPlaceholder('Choose a role to add…')
        .setMinValues(1)
        .setMaxValues(1);
    const components: Array<
        ContainerBuilder | ActionRowBuilder<RoleSelectMenuBuilder> | ActionRowBuilder<StringSelectMenuBuilder>
    > = [container, new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(addRole)];
    if (rewards.length > 0) {
        const remove = new StringSelectMenuBuilder()
            .setCustomId(ADMIN_REWARD_REMOVE_ID)
            .setPlaceholder('Remove an existing reward…')
            .addOptions(
                rewards.slice(0, MAX_SELECT_OPTIONS).map((reward) => ({
                    label: `${reward.threshold} invites`,
                    value: String(reward.threshold),
                    description: `Remove reward role ${reward.roleId}`,
                })),
            );
        components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(remove));
    }
    await interaction.reply({ components, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
}

async function showLabels(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    const labels = ctx.repos.inviteLabels.list(guild.id);
    const container = adminContainer(
        '🏷️ Invite labels',
        'Add a source label with or without an automatic role, or remove an existing label.',
        EMBED_COLORS.labels,
    );
    if (labels.length === 0) {
        container.addTextDisplayComponents((text) => text.setContent('No invite labels configured.'));
    } else {
        for (const label of labels.slice(0, 20)) {
            container.addTextDisplayComponents((text) =>
                text.setContent(
                    `**${label.label}** — \`${label.inviteCode}\`${label.autoRoleId ? ` → <@&${label.autoRoleId}>` : ''}`,
                ),
            );
        }
    }
    const addWithoutRole = new ButtonBuilder()
        .setCustomId(ADMIN_LABEL_ADD_ID)
        .setLabel('Add without auto-role')
        .setEmoji('➕')
        .setStyle(ButtonStyle.Primary);
    const addRole = new RoleSelectMenuBuilder()
        .setCustomId(ADMIN_LABEL_ROLE_ID)
        .setPlaceholder('Add a label with this auto-role…')
        .setMinValues(1)
        .setMaxValues(1);
    const components: Array<
        | ContainerBuilder
        | ActionRowBuilder<ButtonBuilder>
        | ActionRowBuilder<RoleSelectMenuBuilder>
        | ActionRowBuilder<StringSelectMenuBuilder>
    > = [
        container,
        new ActionRowBuilder<ButtonBuilder>().addComponents(addWithoutRole),
        new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(addRole),
    ];
    if (labels.length > 0) {
        const remove = new StringSelectMenuBuilder()
            .setCustomId(ADMIN_LABEL_REMOVE_ID)
            .setPlaceholder('Remove an invite label…')
            .addOptions(
                labels.slice(0, MAX_SELECT_OPTIONS).map((label) => ({
                    label: label.label.slice(0, 100),
                    value: label.inviteCode,
                    description: `discord.gg/${label.inviteCode}`.slice(0, 100),
                })),
            );
        components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(remove));
    }
    await interaction.reply({ components, flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
}

async function showExport(interaction: StringSelectMenuInteraction): Promise<void> {
    const container = adminContainer(
        '📤 Export data',
        'Choose the CSV dataset to generate. Exports are private.',
        0x57f287,
    );
    const leaderboard = new ButtonBuilder()
        .setCustomId(ADMIN_EXPORT_LEADERBOARD_ID)
        .setLabel('Leaderboard CSV')
        .setEmoji('🏆')
        .setStyle(ButtonStyle.Primary);
    const joins = new ButtonBuilder()
        .setCustomId(ADMIN_EXPORT_JOINS_ID)
        .setLabel('Join history CSV')
        .setEmoji('📋')
        .setStyle(ButtonStyle.Secondary);
    await interaction.reply({
        components: [container, new ActionRowBuilder<ButtonBuilder>().addComponents(leaderboard, joins)],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    });
}

function configModal(key: ConfigKey, currentValue: string | number | null): ModalBuilder {
    const value = new TextInputBuilder()
        .setCustomId('value')
        .setLabel(`${key} (empty = reset)`)
        .setStyle(key === 'welcome_template' ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setRequired(false)
        .setMaxLength(key === 'welcome_template' ? 1000 : 100);
    if (currentValue !== null) value.setValue(String(currentValue));
    return new ModalBuilder()
        .setCustomId(`admin:config:set:${key}`)
        .setTitle('Edit configuration')
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(value));
}

function bonusModal(userId: string, current: number): ModalBuilder {
    const amount = new TextInputBuilder()
        .setCustomId('amount')
        .setLabel('Signed change (0 = show only)')
        .setPlaceholder('Example: 5 or -3')
        .setValue('0')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(6);
    return new ModalBuilder()
        .setCustomId(`admin:bonus:adjust:${userId}`)
        .setTitle(`Bonus balance: ${current}`)
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(amount));
}

function rewardModal(roleId: string): ModalBuilder {
    const threshold = new TextInputBuilder()
        .setCustomId('threshold')
        .setLabel('Validated invites required')
        .setPlaceholder('Example: 10')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(7);
    return new ModalBuilder()
        .setCustomId(`admin:reward:add:${roleId}`)
        .setTitle('Add role reward')
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(threshold));
}

function labelModal(roleId: string): ModalBuilder {
    const code = new TextInputBuilder()
        .setCustomId('code')
        .setLabel('Invite code or URL')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(100);
    const label = new TextInputBuilder()
        .setCustomId('label')
        .setLabel('Source label')
        .setPlaceholder('Example: YouTube')
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(50);
    return new ModalBuilder()
        .setCustomId(`admin:label:add:${roleId}`)
        .setTitle('Add invite label')
        .addComponents(
            new ActionRowBuilder<TextInputBuilder>().addComponents(code),
            new ActionRowBuilder<TextInputBuilder>().addComponents(label),
        );
}

async function inspectMember(interaction: UserSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const guild = interaction.guild;
    const target = interaction.users.first();
    if (!guild || !target) return;
    const locale = ctx.repos.guildConfig.getLocale(guild.id);
    const inviteCode = ctx.repos.userInvites.get(target.id, guild.id)?.inviteCode ?? null;
    const validated = ctx.repos.trackedJoins.countByStatus(guild.id, target.id, 'validated');
    const pending = ctx.repos.trackedJoins.countByStatus(guild.id, target.id, 'pending');
    const bonus = ctx.repos.bonusInvites.get(guild.id, target.id);
    const flagged = ctx.repos.joinHistory.getFlaggedForUser(guild.id, target.id);
    const trackedJoin = ctx.repos.trackedJoins.getByInvitee(guild.id, target.id);
    const joinHistory = trackedJoin ? null : ctx.repos.joinHistory.getLatestForUser(guild.id, target.id);
    const inviterId = trackedJoin?.inviterId ?? joinHistory?.inviterId ?? null;
    const invited = ctx.repos.trackedJoins.listByInviter(guild.id, target.id, 6);
    const container = adminContainer(
        `📊 ${t('check.embed_title', { username: target.username }, locale)}`,
        inviteCode
            ? `🔗 https://discord.gg/${inviteCode}`
            : t('check.error_no_invite', { user_tag: target.username }, locale),
        EMBED_COLORS.check,
    ).addTextDisplayComponents((text) =>
        text.setContent(
            `✅ **Validated** \`${validated}\` · ⏳ **Pending** \`${pending}\` · 🎁 **Bonus** \`${bonus}\` · Σ **Total** \`${validated + bonus}\``,
        ),
    );
    container.addTextDisplayComponents((text) =>
        text.setContent(`**Invited by:** ${inviterId ? `<@${inviterId}>` : '_(unknown or no record)_'}`),
    );
    if (invited.length > 0) {
        container.addTextDisplayComponents((text) => text.setContent('### 📋 Recently invited members'));
        for (const row of invited.slice(0, 5)) {
            container.addTextDisplayComponents((text) =>
                text.setContent(`${row.status === 'validated' ? '✅' : '⏳'} <@${row.inviteeId}>`),
            );
        }
        if (invited.length > 5) {
            container.addTextDisplayComponents((text) =>
                text.setContent('-# More records are available in the CSV export.'),
            );
        }
    }
    if (flagged.length > 0) {
        container.addTextDisplayComponents((text) =>
            text.setContent(`### 🚨 Flagged rejoin history: ${flagged.length}`),
        );
        for (const row of flagged.slice(0, 5)) {
            container.addTextDisplayComponents((text) =>
                text.setContent(
                    `• \`${row.joinTimestamp}\` — ${row.inviterId ? `<@${row.inviterId}>` : 'unknown inviter'}`,
                ),
            );
        }
    }
    await interaction.reply({
        components: [container],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
    });
}

async function exportData(
    interaction: ButtonInteraction,
    ctx: AppContext,
    kind: 'leaderboard' | 'joins',
): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let csv: string;
    let filename: string;
    if (kind === 'leaderboard') {
        const rows = ctx.repos.trackedJoins.getLeaderboard(guild.id, LEADERBOARD_EXPORT_LIMIT, 'all');
        const presence = await fetchMembersBatch(
            guild,
            rows.map((row) => row.inviterId),
            `[AdminExport][Guild:${guild.id}]`,
        );
        csv = toCsv(
            ['rank', 'userId', 'displayName', 'validated', 'bonus', 'total'],
            rows.map((row, index) => {
                const member = presence.get(row.inviterId);
                const displayName = member?.status === 'present' ? member.member.displayName : '';
                const validated = ctx.repos.trackedJoins.countByStatus(guild.id, row.inviterId, 'validated');
                const bonus = ctx.repos.bonusInvites.get(guild.id, row.inviterId);
                return [index + 1, row.inviterId, displayName, validated, bonus, row.count];
            }),
        );
        filename = `leaderboard-${guild.id}.csv`;
    } else {
        const rows = ctx.repos.trackedJoins.listAllInGuild(guild.id, JOINS_EXPORT_LIMIT);
        csv = toCsv(
            ['inviteeId', 'inviterId', 'inviteCode', 'status', 'joinedAt', 'validatedAt', 'leftAt'],
            rows.map((row) => [
                row.inviteeId,
                row.inviterId,
                row.inviteCodeUsed,
                row.status,
                row.joinTimestamp,
                row.validationTimestamp,
                row.leaveTimestamp,
            ]),
        );
        filename = `joins-${guild.id}.csv`;
    }
    await interaction.editReply({
        content: `Export ready: **${filename}**`,
        files: [new AttachmentBuilder(Buffer.from(csv, 'utf8'), { name: filename })],
    });
    logInfo(`[AdminExport][Guild:${guild.id}][User:${interaction.user.id}] Exported ${kind}.`);
}

export async function handleAdminStringSelect(
    interaction: StringSelectMenuInteraction,
    ctx: AppContext,
): Promise<boolean> {
    if (!interaction.customId.startsWith('admin:')) return false;
    if (!(await ensureAdminAccess(interaction))) return true;
    const value = interaction.values[0];
    if (!value || !interaction.guild) return true;

    if (interaction.customId === ADMIN_SECTION_CUSTOM_ID) {
        switch (value) {
            case 'config':
                await showConfig(interaction, ctx);
                break;
            case 'members':
                await showMembers(interaction);
                break;
            case 'rewards':
                await showRewards(interaction, ctx);
                break;
            case 'labels':
                await showLabels(interaction, ctx);
                break;
            case 'export':
                await showExport(interaction);
                break;
            default:
                await interaction.reply({ content: 'Unknown admin section.', flags: MessageFlags.Ephemeral });
        }
        return true;
    }
    if (interaction.customId === ADMIN_CONFIG_KEY_ID && isConfigKey(value)) {
        const current = ctx.repos.guildConfig.getOrDefault(interaction.guild.id)[value];
        await interaction.showModal(configModal(value, current));
        return true;
    }
    if (interaction.customId === ADMIN_REWARD_REMOVE_ID) {
        const threshold = z.coerce.number().int().positive().safeParse(value);
        if (!threshold.success) throw new Error('Invalid reward threshold.');
        const removed = ctx.repos.roleRewards.removeByThreshold(interaction.guild.id, threshold.data);
        await interaction.reply({
            content: removed ? `Removed reward at ${threshold.data} invites.` : 'Reward no longer exists.',
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }
    if (interaction.customId === ADMIN_LABEL_REMOVE_ID) {
        const removed = ctx.repos.inviteLabels.remove(interaction.guild.id, value);
        await interaction.reply({
            content: removed ? `Removed label from \`${value}\`.` : 'Label no longer exists.',
            flags: MessageFlags.Ephemeral,
        });
        return true;
    }
    await interaction.reply({
        content: 'This admin control is no longer valid. Reopen `/admin`.',
        flags: MessageFlags.Ephemeral,
    });
    return true;
}

export async function handleAdminUserSelect(interaction: UserSelectMenuInteraction, ctx: AppContext): Promise<boolean> {
    if (!interaction.customId.startsWith('admin:')) return false;
    if (!(await ensureAdminAccess(interaction))) return true;
    const user = interaction.users.first();
    if (!user || !interaction.guild) return true;
    if (interaction.customId === ADMIN_INSPECT_USER_ID) {
        await inspectMember(interaction, ctx);
    } else if (interaction.customId === ADMIN_BONUS_USER_ID) {
        await interaction.showModal(bonusModal(user.id, ctx.repos.bonusInvites.get(interaction.guild.id, user.id)));
    } else {
        await interaction.reply({
            content: 'This admin control is no longer valid. Reopen `/admin`.',
            flags: MessageFlags.Ephemeral,
        });
    }
    return true;
}

export async function handleAdminRoleSelect(interaction: RoleSelectMenuInteraction): Promise<boolean> {
    if (!interaction.customId.startsWith('admin:')) return false;
    if (!(await ensureAdminAccess(interaction))) return true;
    const roleId = interaction.values[0];
    if (!roleId) return true;
    if (interaction.customId === ADMIN_REWARD_ROLE_ID) {
        await interaction.showModal(rewardModal(roleId));
    } else if (interaction.customId === ADMIN_LABEL_ROLE_ID) {
        await interaction.showModal(labelModal(roleId));
    } else {
        await interaction.reply({
            content: 'This admin control is no longer valid. Reopen `/admin`.',
            flags: MessageFlags.Ephemeral,
        });
    }
    return true;
}

export async function handleAdminButton(interaction: ButtonInteraction, ctx: AppContext): Promise<boolean> {
    if (!interaction.customId.startsWith('admin:')) return false;
    if (!(await ensureAdminAccess(interaction))) return true;
    if (interaction.customId === ADMIN_LABEL_ADD_ID) {
        await interaction.showModal(labelModal('none'));
    } else if (interaction.customId === ADMIN_EXPORT_LEADERBOARD_ID) {
        await exportData(interaction, ctx, 'leaderboard');
    } else if (interaction.customId === ADMIN_EXPORT_JOINS_ID) {
        await exportData(interaction, ctx, 'joins');
    } else {
        await interaction.reply({
            content: 'This admin control is no longer valid. Reopen `/admin`.',
            flags: MessageFlags.Ephemeral,
        });
    }
    return true;
}

export async function handleAdminModal(interaction: ModalSubmitInteraction, ctx: AppContext): Promise<boolean> {
    if (!interaction.customId.startsWith('admin:')) return false;
    if (!(await ensureAdminAccess(interaction))) return true;
    const guild = interaction.guild;
    if (!guild) return true;

    if (interaction.customId.startsWith('admin:config:set:')) {
        const key = interaction.customId.slice('admin:config:set:'.length);
        if (!isConfigKey(key)) throw new Error('Unknown configuration key.');
        const raw = interaction.fields.getTextInputValue('value').trim();
        if (!raw) {
            ctx.repos.guildConfig.reset(guild.id, key);
            await interaction.reply({
                content: `\`${key}\` reset to its environment default.`,
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }
        const parsed = CONFIG_VALUE_SCHEMAS[key].safeParse(raw);
        if (!parsed.success) {
            await interaction.reply({
                content: `Invalid value for \`${key}\`: ${parsed.error.issues[0]?.message ?? 'invalid value'}.`,
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }
        ctx.repos.guildConfig.set(guild.id, key, parsed.data as string | number);
        await interaction.reply({ content: `\`${key}\` updated.`, flags: MessageFlags.Ephemeral });
        return true;
    }

    if (interaction.customId.startsWith('admin:bonus:adjust:')) {
        const userId = interaction.customId.slice('admin:bonus:adjust:'.length);
        if (!SNOWFLAKE.test(userId)) throw new Error('Invalid member ID.');
        const parsed = z.coerce
            .number()
            .int()
            .min(-MAX_BONUS_ADJUSTMENT)
            .max(MAX_BONUS_ADJUSTMENT)
            .safeParse(interaction.fields.getTextInputValue('amount'));
        if (!parsed.success) {
            await interaction.reply({
                content: `Enter an integer between -${MAX_BONUS_ADJUSTMENT} and ${MAX_BONUS_ADJUSTMENT}.`,
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }
        if (parsed.data > 0) {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const current = ctx.repos.bonusInvites.adjust(guild.id, userId, parsed.data);
            const validated = ctx.repos.trackedJoins.countByStatus(guild.id, userId, 'validated');
            const member = await guild.members.fetch(userId).catch(() => null);
            if (member) await assignEligibleRoles(ctx, guild, member, validated + current);
            await interaction.editReply({
                content: `Bonus balance for <@${userId}>: \`${current}\` (total: \`${validated + current}\`).`,
                allowedMentions: { parse: [] },
            });
            return true;
        }
        const current =
            parsed.data === 0
                ? ctx.repos.bonusInvites.get(guild.id, userId)
                : ctx.repos.bonusInvites.adjust(guild.id, userId, parsed.data);
        const validated = ctx.repos.trackedJoins.countByStatus(guild.id, userId, 'validated');
        await interaction.reply({
            content: `Bonus balance for <@${userId}>: \`${current}\` (total: \`${validated + current}\`).`,
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
        });
        return true;
    }

    if (interaction.customId.startsWith('admin:reward:add:')) {
        const roleId = interaction.customId.slice('admin:reward:add:'.length);
        const threshold = z.coerce
            .number()
            .int()
            .positive()
            .max(1_000_000)
            .safeParse(interaction.fields.getTextInputValue('threshold'));
        if (!SNOWFLAKE.test(roleId) || !threshold.success) {
            await interaction.reply({ content: 'Invalid role or threshold.', flags: MessageFlags.Ephemeral });
            return true;
        }
        const role = guild.roles.cache.get(roleId);
        if (!role) {
            await interaction.reply({ content: 'That role no longer exists.', flags: MessageFlags.Ephemeral });
            return true;
        }
        const assignability = canAssignRole(guild, role);
        if (!assignability.ok) {
            await interaction.reply({
                content: `I cannot assign **${role.name}**: ${assignability.reason}.`,
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }
        try {
            ctx.repos.roleRewards.add(guild.id, threshold.data, roleId);
            await interaction.reply({
                content: `Added **${role.name}** at \`${threshold.data}\` validated invites.`,
                flags: MessageFlags.Ephemeral,
            });
        } catch (error) {
            await interaction.reply({
                content: `Could not add reward: ${getErrorMessage(error)}`,
                flags: MessageFlags.Ephemeral,
            });
        }
        return true;
    }

    if (interaction.customId.startsWith('admin:label:add:')) {
        const roleId = interaction.customId.slice('admin:label:add:'.length);
        const code = normalizeInviteCode(interaction.fields.getTextInputValue('code'));
        const label = interaction.fields.getTextInputValue('label').trim();
        if (!code || !label) {
            await interaction.reply({ content: 'Invite code and label are required.', flags: MessageFlags.Ephemeral });
            return true;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
            const invite = await guild.invites.fetch({ code, force: true });
            if (invite.guild?.id && invite.guild.id !== guild.id) {
                await interaction.editReply({ content: `Invite \`${code}\` belongs to another server.` });
                return true;
            }
        } catch (error) {
            if (isUnknownInvite(error)) {
                await interaction.editReply({ content: `Invite \`${code}\` does not exist on this server.` });
                return true;
            }
            throw error;
        }
        if (roleId !== 'none') {
            const role = guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId).catch(() => null));
            if (!role) {
                await interaction.editReply({ content: 'The selected auto-role no longer exists.' });
                return true;
            }
            const assignability = canAssignRole(guild, role);
            if (!assignability.ok) {
                await interaction.editReply({ content: `I cannot assign **${role.name}**: ${assignability.reason}.` });
                return true;
            }
        }
        ctx.repos.inviteLabels.upsert(guild.id, code, label, roleId === 'none' ? null : roleId);
        await interaction.editReply({
            content: `Labeled \`${code}\` as **${label}**${roleId === 'none' ? '' : ` with auto-role <@&${roleId}>`}.`,
            allowedMentions: { parse: [] },
        });
        return true;
    }

    await interaction.reply({
        content: 'This admin form is no longer valid. Reopen `/admin`.',
        flags: MessageFlags.Ephemeral,
    });
    return true;
}
