import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { buildQueuePayload } from '../../music/controlPanel.js';
import { buildErrorCard } from '../../utils/componentsV2.js';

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
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'queue',
      requirePlayer: true,
      requireTrack: false,
      requireVoiceChannel: false,
      requireDj: false,
    });
    if (!check.ok) {
      return interaction.editReply(buildErrorCard('Queue unavailable', check.reason, 'Use /play or /search to start playback.'));
    }

    const requestedPage = interaction.options.getInteger('page') ?? 1;
    const { components, flags, allowedMentions } = buildQueuePayload(check.player, requestedPage, 10, { edit: true });
    return interaction.editReply({ components, flags, allowedMentions });
  },
};
