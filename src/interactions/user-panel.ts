import {
    type APISelectMenuOption,
    ContainerBuilder,
    MessageFlags,
    SeparatorSpacingSize,
    type StringSelectMenuInteraction,
} from 'discord.js';
import { renderLeaderboardPage } from '@/commands/leaderboard.ts';
import { EMBED_COLORS, JOIN_STATUS_EMOJI } from '@/config/constants.ts';
import { t } from '@/i18n/translator.ts';
import type { LeaderboardPeriod } from '@/types/db.ts';
import type { AppContext } from '@/types/discord.ts';
import { logInfo } from '@/utils/logger.ts';
import { toDiscordTimestamp } from '@/utils/time.ts';

export const USER_PANEL_CUSTOM_ID = 'panel:user';

export const USER_PANEL_OPTIONS = [
    {
        label: 'Leaderboard — all time',
        value: 'leaderboard:all',
        description: 'Top inviters on this server',
        emoji: { name: '🏆' },
    },
    {
        label: 'Leaderboard — 7 days',
        value: 'leaderboard:week',
        description: 'Recent validated invitations',
        emoji: { name: '📅' },
    },
    {
        label: 'Leaderboard — 30 days',
        value: 'leaderboard:month',
        description: 'Monthly validated invitations',
        emoji: { name: '🗓️' },
    },
    {
        label: 'My invited members',
        value: 'invited',
        description: 'People attributed to your links',
        emoji: { name: '📋' },
    },
    { label: 'Who invited me?', value: 'who-invited', description: 'Your join attribution', emoji: { name: '🔍' } },
    { label: 'Server statistics', value: 'stats', description: 'Overall invite activity', emoji: { name: '📈' } },
    { label: 'Join sources', value: 'sources', description: 'Results of labeled invite links', emoji: { name: '🏷️' } },
] satisfies APISelectMenuOption[];

const MAX_LISTED_INVITES = 20;
const MAX_SHOWN_SOURCES = 30;

async function showLeaderboard(
    interaction: StringSelectMenuInteraction,
    ctx: AppContext,
    period: LeaderboardPeriod,
): Promise<void> {
    const { guild } = interaction;
    if (!guild) return;

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { components } = await renderLeaderboardPage(ctx, guild, 0, period);
    await interaction.editReply({ components, flags: MessageFlags.IsComponentsV2 });
}

async function showInvited(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const { guild, user } = interaction;
    if (!guild) return;
    const locale = ctx.repos.guildConfig.getLocale(guild.id);
    const rows = ctx.repos.trackedJoins.listByInviter(guild.id, user.id, MAX_LISTED_INVITES + 1);
    const hasMore = rows.length > MAX_LISTED_INVITES;
    const shown = hasMore ? rows.slice(0, MAX_LISTED_INVITES) : rows;
    const validated = ctx.repos.trackedJoins.countByStatus(guild.id, user.id, 'validated');
    const pending = ctx.repos.trackedJoins.countByStatus(guild.id, user.id, 'pending');
    const bonus = ctx.repos.bonusInvites.get(guild.id, user.id);

    const container = new ContainerBuilder()
        .setAccentColor(EMBED_COLORS.invited)
        .addTextDisplayComponents((text) =>
            text.setContent(`## 📋 ${t('invited.embed_title', { username: user.username }, locale)}`),
        )
        .addTextDisplayComponents((text) =>
            text.setContent(`✅ \`${validated}\` · ⏳ \`${pending}\` · 🎁 \`${bonus}\` · Σ \`${validated + bonus}\``),
        )
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small));

    if (shown.length === 0) {
        container.addTextDisplayComponents((text) =>
            text.setContent(t('invited.no_data', { username: user.username }, locale)),
        );
    } else {
        for (const row of shown) {
            container.addTextDisplayComponents((text) =>
                text.setContent(
                    `${JOIN_STATUS_EMOJI[row.status]} <@${row.inviteeId}> — ${toDiscordTimestamp(row.joinTimestamp)}`,
                ),
            );
        }
        if (hasMore) {
            container.addTextDisplayComponents((text) =>
                text.setContent(t('invited.more_footer', { shown: MAX_LISTED_INVITES }, locale)),
            );
        }
    }

    await interaction.reply({
        components: [container],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
    });
}

async function showInviter(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const { guild, user } = interaction;
    if (!guild) return;
    const locale = ctx.repos.guildConfig.getLocale(guild.id);
    const tracked = ctx.repos.trackedJoins.getByInvitee(guild.id, user.id);
    const history = tracked ? null : ctx.repos.joinHistory.getLatestForUser(guild.id, user.id);
    const inviterId = tracked?.inviterId ?? history?.inviterId ?? null;
    const inviteCode = tracked?.inviteCodeUsed ?? history?.inviteCodeUsed ?? null;
    const joinedAt = tracked?.joinTimestamp ?? history?.joinTimestamp ?? null;

    let body: string;
    if (inviterId) {
        body = t(
            'whoinvited.result',
            {
                username: user.username,
                inviter: `<@${inviterId}>`,
                code: inviteCode ?? '?',
                joined_at: joinedAt ? toDiscordTimestamp(joinedAt) : '?',
            },
            locale,
        );
        if (tracked) body += `\n${JOIN_STATUS_EMOJI[tracked.status]} ${t(`status.${tracked.status}`, {}, locale)}`;
    } else if (joinedAt) {
        body = t('whoinvited.unknown_inviter', { username: user.username }, locale);
    } else {
        body = t('whoinvited.no_data', { username: user.username }, locale);
    }

    const container = new ContainerBuilder()
        .setAccentColor(EMBED_COLORS.whoInvited)
        .addTextDisplayComponents((text) =>
            text.setContent(`## 🔍 ${t('whoinvited.embed_title', { username: user.username }, locale)}`),
        )
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents((text) => text.setContent(body));

    await interaction.reply({
        components: [container],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
    });
}

async function showStats(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const { guild } = interaction;
    if (!guild) return;
    const locale = ctx.repos.guildConfig.getLocale(guild.id);
    const totals = ctx.repos.trackedJoins.statusTotals(guild.id);
    const history = ctx.repos.joinHistory.guildStats(guild.id);
    const top = ctx.repos.trackedJoins.getLeaderboard(guild.id, 1, 'all')[0] ?? null;

    const container = new ContainerBuilder()
        .setAccentColor(EMBED_COLORS.stats)
        .addTextDisplayComponents((text) =>
            text.setContent(`## 📈 ${t('stats.embed_title', { guild_name: guild.name }, locale)}`),
        )
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents((text) =>
            text.setContent(
                `${JOIN_STATUS_EMOJI.validated} **${t('status.validated', {}, locale)}** \`${totals.validated}\` · ` +
                    `${JOIN_STATUS_EMOJI.pending} **${t('status.pending', {}, locale)}** \`${totals.pending}\``,
            ),
        )
        .addTextDisplayComponents((text) =>
            text.setContent(
                `${JOIN_STATUS_EMOJI.left_early} **${t('status.left_early', {}, locale)}** \`${totals.left_early}\` · ` +
                    `${JOIN_STATUS_EMOJI.flagged} **${t('status.flagged', {}, locale)}** \`${totals.flagged}\``,
            ),
        )
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents((text) =>
            text.setContent(
                t(
                    'stats.history_line',
                    { joins: history.joins, leaves: history.leaves, rejoins: history.flaggedRejoins },
                    locale,
                ),
            ),
        );

    if (top) {
        container.addTextDisplayComponents((text) =>
            text.setContent(t('stats.top_inviter', { inviter: `<@${top.inviterId}>`, count: top.count }, locale)),
        );
    }
    container
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents((text) => text.setContent(`-# ${t('stats.footer', {}, locale)}`));

    await interaction.reply({
        components: [container],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
    });
}

async function showSources(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const { guild } = interaction;
    if (!guild) return;
    const locale = ctx.repos.guildConfig.getLocale(guild.id);
    const stats = ctx.repos.inviteLabels.sourceStats(guild.id);
    const totalJoins = ctx.repos.joinHistory.guildStats(guild.id).joins;
    const labeledJoins = stats.reduce((sum, source) => sum + source.count, 0);
    const otherJoins = Math.max(0, totalJoins - labeledJoins);
    const container = new ContainerBuilder()
        .setAccentColor(EMBED_COLORS.labels)
        .addTextDisplayComponents((text) =>
            text.setContent(`## 🏷️ ${t('sources.embed_title', { guild_name: guild.name }, locale)}`),
        )
        .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small));

    if (stats.length === 0) {
        container.addTextDisplayComponents((text) => text.setContent(t('sources.no_labels', {}, locale)));
    } else {
        const shown = stats.slice(0, MAX_SHOWN_SOURCES);
        const max = Math.max(1, ...shown.map((source) => source.count));
        for (const source of shown) {
            const bar = '█'.repeat(Math.round((source.count / max) * 12)).padEnd(12, '░');
            container.addTextDisplayComponents((text) =>
                text.setContent(`\`${bar}\` **${source.label}** — \`${source.count}\``),
            );
        }
        container
            .addSeparatorComponents((separator) => separator.setSpacing(SeparatorSpacingSize.Small))
            .addTextDisplayComponents((text) =>
                text.setContent(t('sources.other_line', { count: otherJoins, total: totalJoins }, locale)),
            );
    }

    await interaction.reply({
        components: [container],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
    });
}

export async function handleUserPanel(interaction: StringSelectMenuInteraction, ctx: AppContext): Promise<void> {
    const action = interaction.values[0];
    if (!interaction.guild || !action) return;

    if (action === 'leaderboard:all' || action === 'leaderboard:week' || action === 'leaderboard:month') {
        await showLeaderboard(interaction, ctx, action.slice('leaderboard:'.length) as LeaderboardPeriod);
        logInfo(`[UserPanel][Guild:${interaction.guild.id}][User:${interaction.user.id}] Opened ${action}.`);
        return;
    }

    switch (action) {
        case 'invited':
            await showInvited(interaction, ctx);
            break;
        case 'who-invited':
            await showInviter(interaction, ctx);
            break;
        case 'stats':
            await showStats(interaction, ctx);
            break;
        case 'sources':
            await showSources(interaction, ctx);
            break;
        default:
            await interaction.reply({ content: 'Unknown panel section.', flags: MessageFlags.Ephemeral });
            return;
    }

    logInfo(`[UserPanel][Guild:${interaction.guild.id}][User:${interaction.user.id}] Opened ${action}.`);
}
