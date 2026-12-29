import { MessageFlags } from 'discord.js';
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
    if (!VALID_ACTIONS.has(action)) {
      return interaction.reply({
        content: 'Unknown leaderboard action.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const rows = await guildRankings(client, interaction.guildId);
    const targetPage = action === 'first' ? 1 : (Number(rawPage) || 1);
    return interaction.update(buildLeaderboardPayload(rows, interaction.user.id, targetPage, { edit: true }));
  },
};
