import { EmbedBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { isCommandOwner as isOwner } from '../../config/bot.js';
import { disableCommand, enableCommand, isProtectedCommand } from '../../services/commandAccessService.js';
import { saveRuntimeSettings } from '../../services/runtimeSettings.js';

const enabledOption = option => option.setName('enabled').setDescription('Enable or disable').setRequired(true);

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setDefaultMemberPermissions(0n)
    .setName('owner')
    .setDescription('Manage the bot as an owner')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(sub => sub
      .setName('maintenance')
      .setDescription('Set maintenance mode for all servers')
      .addBooleanOption(enabledOption)
      .addStringOption(option => option.setName('message')
        .setDescription('Message shown during maintenance').setMaxLength(500)))
    .addSubcommand(sub => sub
      .setName('toggle')
      .setDescription('Enable or disable a command in this server')
      .addStringOption(option => option.setName('command')
        .setDescription('Command name, for example ping').setMaxLength(33).setRequired(true))
      .addBooleanOption(enabledOption))
    .addSubcommand(sub => sub.setName('shutdown').setDescription('Shut down gracefully'))
    .addSubcommand(sub => sub
      .setName('nodes')
      .setDescription('View Lavalink v4 audio node diagnostics and optionally reconnect')
      .addBooleanOption(option => option.setName('reconnect')
        .setDescription('Trigger a reconnect on Lavalink nodes'))
      .addStringOption(option => option.setName('node')
        .setDescription('Optional node ID to reconnect').setMaxLength(64))),

  async execute(interaction) {
    const reply = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!isOwner(interaction.user.id)) return reply('Only bot owners can use this command.');

    const { client, options, guildId } = interaction;
    const action = options.getSubcommand();
    if (action === 'shutdown') {
      await reply('Shutting down gracefully.');
      // Shutdown drains this event too. Let the handler finish independently.
      void client.shutdown('OWNER');
      return;
    }

    if (action === 'nodes') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!client.music?.configured) {
        return interaction.editReply('Lavalink is not configured. Set a node list, host or dynamic API in the environment.');
      }

      const shouldReconnect = options.getBoolean('reconnect') ?? false;
      const targetNode = options.getString('node')?.trim() || null;
      let reconnectNote = null;
      if (shouldReconnect) {
        const result = await client.music.reconnectNodes(targetNode);
        reconnectNote = result.message;
      }

      const diagnostics = client.music.getNodeDiagnostics();
      const summary = client.music.getSummary();
      const embed = new EmbedBuilder()
        .setTitle('Lavalink v4 Nodes')
        .setColor(summary.connectedCount > 0 ? 0x57f287 : 0xed4245)
        .setDescription(
          [
            `Connected: **${summary.connectedCount}/${summary.totalCount}** · Active players: **${summary.activePlayers}**`,
            ...(reconnectNote ? [reconnectNote] : []),
          ].join('\n'),
        );

      diagnostics.sort((a, b) => Number(b.quarantined) - Number(a.quarantined));
      for (const node of diagnostics.slice(0, 25)) {
        const lines = [
          ...(node.quarantined ? [`Automatic retry <t:${Math.ceil(node.quarantineUntil / 1000)}:R> · Set reconnect to true to retry now.`] : []),
          `State: **${node.connected ? 'Online' : node.state}** (${node.secure ? 'TLS' : 'WS'} \`${node.host}:${node.port}\`)`,
          `Ping: \`${node.ping >= 0 ? `${node.ping} ms` : 'n/a'}\` · Players: \`${node.playingPlayers}/${node.players}\``,
          `CPU: \`${node.cpuLoad}%\` · RAM: \`${node.memoryUsedMb} MB\` · Version: \`${node.version}\``,
          node.daveReady ? 'DAVE E2EE: Ready (v4.2+)' : `Warning: ${node.daveWarning}`,
        ];
        const name = `Node: ${node.id}`;
        const value = lines.join('\n').slice(0, 1024);
        if (embed.length + name.length + value.length > 6000) break;
        embed.addFields({ name, value, inline: false });
      }

      return interaction.editReply({ embeds: [embed] });
    }

    const enabled = options.getBoolean('enabled', true);
    const status = enabled ? 'enabled' : 'disabled';
    if (action === 'maintenance') {
      const message = options.getString('message')?.trim();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await saveRuntimeSettings(client, {
        maintenanceMode: enabled,
        ...(message && { maintenanceMessage: message }),
      });
      return interaction.editReply(`Global maintenance mode ${status}.`);
    }

    if (action === 'toggle') {
      if (!guildId) return reply('Use this command in a server.');
      const name = options.getString('command', true).trim().replace(/^\//, '').toLowerCase();
      if (!client.commands.has(name)) return reply('Unknown command.');
      if (isProtectedCommand(name)) return reply('This command is protected.');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const toggle = enabled ? enableCommand : disableCommand;
      await toggle(client, guildId, name, interaction.traceContext);
      return interaction.editReply(`/${name} is ${status} in this server.`);
    }

    return reply('Unknown owner action.');
  },
};
