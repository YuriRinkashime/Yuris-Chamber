import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { checkMusicCommandAccess } from '../../music/helpers.js';
import { buildQueueEmbed } from '../../music/controlPanel.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('View the current music queue')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((option) => option
      .setName('page')
      .setDescription('Queue page number')
      .setMinValue(1)
      .setMaxValue(100)),

  async execute(interaction) {
    await interaction.deferReply();

    const check = await checkMusicCommandAccess(interaction, {
      action: 'queue',
      requirePlayer: true,
      requireTrack: false,
      requireVoiceChannel: false,
      requireDj: false,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const requestedPage = interaction.options.getInteger('page') ?? 1;
    const { embed } = buildQueueEmbed(check.player, requestedPage);
    return interaction.editReply({ embeds: [embed] });
  },
};
