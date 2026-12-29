import { MessageFlags } from 'discord.js';
import { extractV2InteractiveComponents } from '../../../utils/componentsV2.js';
import {
  LEADERBOARD_BUTTON_PREFIX,
  buildLeaderboardPayload,
  guildRankings,
} from '../../../commands/Core/leaderboard.js';

const VALID_ACTIONS = new Set(['first', 'prev', 'next', 'last']);

export default {
  name: LEADERBOARD_BUTTON_PREFIX,
  async execute(interaction, client, [action, rawPage]) {
    if (!interaction.guildId) {
      return interaction.reply({
        content: 'Use this button inside a server.',
        flags: MessageFlags.Ephemeral,
      });
    }
    if (action === 'page') return interaction.deferUpdate();
    if (!VALID_ACTIONS.has(action) || !/^[1-9]\d*$/.test(rawPage) || !Number.isSafeInteger(Number(rawPage))) {
      return interaction.reply({
        content: 'Unknown leaderboard action.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferUpdate();
    if (interaction.message?.components) {
      const button = extractV2InteractiveComponents(interaction.message)
        .find(item => item.custom_id === interaction.customId);
      if (!button || button.disabled) return;
    }
    const rows = await guildRankings(client, interaction.guildId);
    const targetPage = action === 'first' ? 1 : action === 'last' ? Math.ceil(rows.length / 10) : Number(rawPage);
    return interaction.editReply(buildLeaderboardPayload(rows, interaction.user.id, targetPage, { edit: true }));
  },
};
