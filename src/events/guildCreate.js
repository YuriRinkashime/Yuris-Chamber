import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.GuildCreate,
  execute(guild) {
    logger.info('Joined guild ' + guild.id, {
      event: 'guild.join',
      guildId: guild.id,
      guildName: guild.name,
      memberCount: guild.memberCount,
    });
  },
};
