import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { isOwner } from '../../config/bot.js';
import { disableCommand, enableCommand, isProtectedCommand } from '../../services/commandAccessService.js';
import { saveRuntimeSettings } from '../../services/runtimeSettings.js';

const enabledOption = option => option.setName('enabled').setDescription('Enable or disable').setRequired(true);

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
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
    .addSubcommand(sub => sub.setName('shutdown').setDescription('Shut down gracefully')),

  async execute(interaction) {
    const reply = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!isOwner(interaction.user.id)) return reply('Only bot owners can use this command.');

    const { client, options, guildId } = interaction;
    const action = options.getSubcommand();
    if (action === 'shutdown') {
      await reply('Shutting down gracefully.');
      return client.shutdown('OWNER');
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
