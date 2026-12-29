import { SlashCommandBuilder, MessageFlags, EmbedBuilder } from 'discord.js';
import {
  formatUptime,
  getBotStartedAt,
  isMaintenanceModeRuntime,
  getMaintenanceMessage,
} from '../../services/runtimeSettings.js';
import { isOwner } from '../../config/bot.js';

export default {
  data: new SlashCommandBuilder()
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

    const client = interaction.client;
    const mem = process.memoryUsage();
    const musicSummary = client.music?.getSummary?.() ?? null;
    const lavalinkValue = musicSummary?.configured
      ? `${musicSummary.connectedCount}/${musicSummary.totalCount} online (${musicSummary.activePlayers} players)`
      : 'Not configured';
    const embed = new EmbedBuilder()
      .setTitle("Yuri's Chamber · Status")
      .setColor(isMaintenanceModeRuntime() ? 0xed4245 : 0x57f287)
      .addFields(
        { name: 'Online as', value: client.user?.tag || 'unknown', inline: true },
        { name: 'Uptime', value: formatUptime(Date.now() - getBotStartedAt()), inline: true },
        { name: 'Ping', value: `${Math.round(client.ws.ping)} ms`, inline: true },
        { name: 'Guilds', value: String(client.guilds.cache.size), inline: true },
        { name: 'Commands', value: String(client.commands?.size || 0), inline: true },
        {
          name: 'Memory',
          value: `${(mem.rss / 1024 / 1024).toFixed(1)} MB`,
          inline: true,
        },
        { name: 'Lavalink', value: lavalinkValue, inline: true },
        {
          name: 'Maintenance',
          value: isMaintenanceModeRuntime()
            ? `**ON**\n${getMaintenanceMessage()}`
            : '**OFF**',
        },
      )
      .setTimestamp();

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
