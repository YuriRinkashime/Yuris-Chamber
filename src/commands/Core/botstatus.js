import { SlashCommandBuilder, MessageFlags } from 'discord.js';
import {
  formatUptime,
  getBotStartedAt,
  isMaintenanceModeRuntime,
  getMaintenanceMessage,
} from '../../services/runtimeSettings.js';
import { isCommandOwner as isOwner } from '../../config/bot.js';
import {
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
  truncateText,
} from '../../utils/componentsV2.js';

function resolveMongoStatus(client) {
  const db = client?.db;
  if (!db) return 'Unavailable';
  if (typeof db.getStatus === 'function') {
    const status = db.getStatus();
    if (status?.connectionType === 'mongodb' && status.isAvailable) {
      return 'Connected (MongoDB)';
    }
    if (status?.connectionType === 'memory') {
      return status.degradedReason ? `Memory Fallback (${status.degradedReason})` : 'Memory Fallback';
    }
    return status?.isAvailable ? `Connected (${status.connectionType || 'unknown'})` : 'Disconnected';
  }
  if (typeof db.get === 'function') {
    return 'Connected';
  }
  return 'Unavailable';
}

export function buildBotStatusPayload(client) {
  const mem = process.memoryUsage();
  const rssMb = (mem.rss / 1024 / 1024).toFixed(1);
  const heapMb = (mem.heapUsed / 1024 / 1024).toFixed(1);
  const musicSummary = client?.music?.getSummary?.() ?? null;
  const lavalinkValue = musicSummary?.configured
    ? `${musicSummary.connectedCount}/${musicSummary.totalCount} online (${musicSummary.activePlayers} players)`
    : 'Not configured';
  const maintenanceOn = isMaintenanceModeRuntime();
  const maintenanceText = maintenanceOn
    ? `**ON** — ${truncateText(getMaintenanceMessage(), 300)}`
    : '**OFF**';

  const container = createContainer({
    accentColor: maintenanceOn ? 'danger' : 'success',
    components: [
      textDisplay(
        `### Yuri's Chamber · Status\nOnline as **${client?.user?.tag || 'unknown'}** · Ping **${Math.round(client?.ws?.ping ?? 0)} ms** · Uptime **${formatUptime(Date.now() - getBotStartedAt())}**`,
        300,
      ),
      separator(),
      textDisplay(
        [
          `**Guilds:** ${client?.guilds?.cache?.size ?? 0} · **Commands:** ${client?.commands?.size || 0}`,
          `**RAM:** ${rssMb} MB RSS (${heapMb} MB heap)`,
          `**Mongo:** ${resolveMongoStatus(client)}`,
          `**Lavalink:** ${lavalinkValue}`,
        ].join('\n'),
        600,
      ),
      separator(),
      textDisplay(`**Maintenance:** ${maintenanceText}`, 400),
    ],
  });

  return buildV2Payload(container, { ephemeral: true });
}

export default {
  data: new SlashCommandBuilder()
    .setDefaultMemberPermissions(0n)
    .setName('botstatus')
    .setDescription('Owner-only: bot uptime and status'),

  category: 'core',

  async execute(interaction) {
    if (!isOwner(interaction.user.id)) {
      return interaction.reply({
        content: '❌ Owner only.',
        flags: MessageFlags.Ephemeral,
      });
    }

    return interaction.reply(buildBotStatusPayload(interaction.client));
  },
};
