import { MessageFlags } from 'discord.js';
import { votePoll } from '../../../services/pollService.js';
import { logger } from '../../../utils/logger.js';

export default {
  name: 'poll_vote',
  async execute(interaction, client, args = []) {
    try {
      await interaction.deferUpdate();
    } catch (error) {
      logger.warn('Poll acknowledgement failed', { code: error.code });
      return;
    }
    const [id, option] = args.length ? args : interaction.customId.split(':').slice(1);
    let content = 'Invalid poll button.';
    if (id && option != null) {
      try {
        content = await votePoll(client, id, option, interaction);
      } catch (error) {
        logger.warn('Poll vote failed', { code: error.code });
        content = 'Could not confirm your vote. Please try again.';
      }
    }
    if (content) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral })
        .catch(error => logger.debug('Vote feedback unavailable', { code: error.code }));
    }
  },
};
