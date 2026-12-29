import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { buildNowPlayingPayload } from '../../music/controlPanel.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Show details and progress for the currently playing track')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'nowplaying',
      requirePlayer: true,
      requireTrack: true,
      requireVoiceChannel: false,
      requireDj: false,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const payload = buildNowPlayingPayload(check.player, check.guildMusicConfig);
    return interaction.editReply(payload);
  },
};
