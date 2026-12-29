import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Skip the currently playing track')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'skip',
      requirePlayer: true,
      requireTrack: true,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { player } = check;
    const title = String(player.queue.current?.info?.title || 'current track').slice(0, 120);
    if (player.queue.tracks.length > 0) {
      await player.skip();
    } else {
      await player.stopPlaying(false, true);
    }

    return interaction.editReply({ content: `Skipped **${title}**.` });
  },
};
