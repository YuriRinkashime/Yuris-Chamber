import { EmbedBuilder, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { getColor, isOwner } from '../../config/bot.js';
import { getGuildMusicConfig, updateGuildMusicConfig } from '../../music/musicState.js';

function canConfigureDj(interaction) {
  if (isOwner(interaction.user?.id)) return true;
  const perms = interaction.member?.permissions;
  if (!perms || typeof perms.has !== 'function') return false;
  return perms.has(PermissionFlagsBits.Administrator) || perms.has(PermissionFlagsBits.ManageGuild);
}

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('dj')
    .setDescription('Configure or view the server DJ role and music settings')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) => sub
      .setName('role')
      .setDescription('Set the DJ role for music controls')
      .addRoleOption((option) => option
        .setName('role')
        .setDescription('Role granted DJ playback control')
        .setRequired(true)))
    .addSubcommand((sub) => sub
      .setName('clear')
      .setDescription('Clear the configured DJ role'))
    .addSubcommand((sub) => sub
      .setName('view')
      .setDescription('View current DJ role and server music settings')),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand(true);

    if (sub === 'view') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const config = await getGuildMusicConfig(interaction.client.db, interaction.guildId);
      const embed = new EmbedBuilder()
        .setTitle('Server Music Settings')
        .setColor(getColor('primary'))
        .addFields(
          { name: 'DJ Role', value: config.djRoleId ? `<@&${config.djRoleId}>` : 'Not set', inline: true },
          { name: 'Default Volume', value: `${config.defaultVolume}%`, inline: true },
          { name: 'Autoplay', value: config.autoplay ? 'Enabled' : 'Disabled', inline: true },
          {
            name: '24/7 Voice',
            value: config.stay247.enabled && config.stay247.voiceChannelId
              ? `Enabled (<#${config.stay247.voiceChannelId}>)`
              : 'Disabled',
            inline: true,
          },
          { name: 'VC Status', value: config.vcStatusEnabled ? 'Enabled' : 'Disabled', inline: true },
        );
      return interaction.editReply({ embeds: [embed] });
    }

    if (!canConfigureDj(interaction)) {
      return interaction.reply({
        content: 'You need **Manage Server** permission to configure the DJ role.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (sub === 'role') {
      const role = interaction.options.getRole('role', true);
      await updateGuildMusicConfig(interaction.client.db, interaction.guildId, { djRoleId: role.id });
      return interaction.editReply({
        content: `DJ role set to <@&${role.id}>.`,
      });
    }

    if (sub === 'clear') {
      await updateGuildMusicConfig(interaction.client.db, interaction.guildId, { djRoleId: null });
      return interaction.editReply({
        content: 'Cleared the server DJ role.',
      });
    }

    return interaction.editReply({ content: 'Unknown DJ action.' });
  },
};
