import { MessageFlags } from 'discord.js';
import { linkAndSyncFromModal } from '../../../services/rankLinkService.js';

export default {
  name: 'ranklink',
  async execute(interaction, _client, [action]) {
    if (action === 'modal') {
      return linkAndSyncFromModal(interaction);
    }

    return interaction.reply({
      content: 'Unknown Rank Hub form.',
      flags: MessageFlags.Ephemeral,
    });
  },
};
