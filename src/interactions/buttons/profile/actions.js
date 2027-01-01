import { MessageFlags } from 'discord.js';
import { buildLeaderboardPayload, guildRankings } from '../../../commands/Core/leaderboard.js';
import { buildValoStatsPayload } from '../../../commands/valorant/valostats.js';
import { withRiotAccount } from '../../../services/rankLinkService.js';
import { buildErrorCard } from '../../../utils/componentsV2.js';

export default {
  name: 'profile',
  async execute(i, client, [action, target]) {
    if (i.guildId) {
      if (action === 'sync') return withRiotAccount(i, 'sync');
      if (action === 'stats' && target) {
        return withRiotAccount(i, 'stats', { formatStats: buildValoStatsPayload, statsUserId: target });
      }
      if (action === 'leaderboard') {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        return i.editReply(buildLeaderboardPayload(await guildRankings(client, i.guildId), i.user.id));
      }
    }
    return i.reply(buildErrorCard('Profile unavailable', 'This control is no longer valid.', 'Run /profile in the server again.', { ephemeral: true }));
  },
};
