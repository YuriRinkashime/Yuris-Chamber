import { MessageFlags } from 'discord.js';
import { buildValoStatsPayload } from '../../../commands/valorant/valostats.js';
import {
  buildRankLinkModal,
  withRiotAccount,
} from '../../../services/rankLinkService.js';

export default {
  name: 'ranklink',
  async execute(interaction, _client, [action]) {
    if (!interaction.guildId) {
      return interaction.reply({
        content: 'Use this button inside a server.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (action === 'open_modal') {
      return interaction.showModal(buildRankLinkModal());
    }

    if (action === 'sync_now') {
      return withRiotAccount(interaction, 'sync');
    }

    if (action === 'my_stats') {
      return withRiotAccount(interaction, 'stats', { formatStats: buildValoStatsPayload });
    }

    return interaction.reply({
      content: 'Unknown Rank Hub action.',
      flags: MessageFlags.Ephemeral,
    });
  },
};
