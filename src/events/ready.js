import { Events } from "discord.js";
import { logger, startupLog } from "../utils/logger.js";
import config from "../config/application.js";
import { reconcileLevelRoles } from "../services/leveling/levelRoleSyncService.js";
import { restoreTempVcs } from "../services/tempVcService.js";

export default {
  name: Events.ClientReady,
  once: true,

  async execute(client) {
    try {
      try {
        const saved = await client.db?.get('bot:presence', null);
        if (saved?.text) {
          const typeMap = {
            Playing: 0,
            Watching: 3,
            Listening: 2,
            Competing: 5,
            Custom: 4,
          };
          const type = typeMap[saved.typeName] ?? 4;
          if (type === 4) {
            await client.user.setPresence({
              activities: [{ name: 'Custom Status', type: 4, state: saved.text }],
              status: 'online',
            });
          } else {
            await client.user.setPresence({
              activities: [{ name: saved.text, type }],
              status: 'online',
            });
          }
          startupLog(`Presence restored: ${saved.typeName} ${saved.text}`);
        } else {
          client.user.setPresence(config.bot.presence);
        }
      } catch (e) {
        logger.warn('Could not restore presence:', e?.message);
        client.user.setPresence(config.bot.presence);
      }

      startupLog(`Ready! Logged in as ${client.user.tag}`);
      startupLog(`Serving ${client.guilds.cache.size} guild(s)`);
      startupLog(`Loaded ${client.commands.size} commands`);

      await restoreTempVcs(client);
      const levelRoleSummary = await reconcileLevelRoles(client);
      startupLog(
        `Level role sync: scanned ${levelRoleSummary.scannedGuilds} guilds, pruned ${levelRoleSummary.prunedRewardEntries} stale rewards, re-awarded ${levelRoleSummary.rolesReAwarded} roles, removed ${levelRoleSummary.rolesRemoved} lower/outdated roles, errors ${levelRoleSummary.errors}`
      );
    } catch (error) {
      logger.error("Error in ready event:", error);
    }
  },
};
