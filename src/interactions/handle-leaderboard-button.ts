import { type ButtonInteraction, MessageFlags } from 'discord.js';
import { renderLeaderboardPage } from '@/commands/leaderboard.ts';
import type { AppContext } from '@/types/discord.ts';
import { logError, logInfo } from '@/utils/logger.ts';
import { parseLeaderboardCustomId } from './leaderboard-buttons.ts';

export async function handleLeaderboardButton(interaction: ButtonInteraction, ctx: AppContext): Promise<void> {
    const state = parseLeaderboardCustomId(interaction.customId);
    if (!state) return;
    if (!interaction.guild) return;

    // Public boards (ranking channel: ownerId '') and legacy ids (ownerId null)
    // carry no owner binding — anyone may paginate them.
    if (state.ownerId && state.ownerId !== interaction.user.id) {
        await interaction
            .reply({
                content: 'This leaderboard belongs to another user. Run `/leaderboard` to get your own.',
                flags: MessageFlags.Ephemeral,
            })
            .catch(() => {});
        return;
    }

    const newPage = state.dir === 'next' ? state.page + 1 : Math.max(0, state.page - 1);
    const prefix = `[LeaderboardBtn][Guild:${interaction.guild.id}][User:${interaction.user.id}]`;

    try {
        // The parent message is already CV2 (cannot opt out when editing); passing the
        // flag again on editReply is the documented, explicit form.
        await interaction.deferUpdate();
        const { components, rowsOnPage } = await renderLeaderboardPage(
            ctx,
            interaction.guild,
            newPage,
            state.period,
            // Preserve the board's binding: owned boards stay owned by the clicker
            // (only they got past the check above); public boards stay public.
            state.ownerId ?? '',
        );
        await interaction.editReply({ components, flags: MessageFlags.IsComponentsV2 });
        logInfo(`${prefix} Navigated to page ${newPage} (period=${state.period}, rows=${rowsOnPage}).`);
    } catch (err) {
        logError(`${prefix} Failed to handle pagination:`, err);
    }
}
