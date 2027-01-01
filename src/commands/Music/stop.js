import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { clearVoiceChannelStatus } from '../../music/controlPanel.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Stop playback, clear the queue, and disconnect (unless 24/7 is on)')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'stop',
      requirePlayer: true,
      requireTrack: false,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    const voiceChannelId = player.voiceChannelId;

    if (guildMusicConfig?.stay247?.enabled) {
      await player.stopPlaying(true, false);
      await music.panels.retirePanel(interaction.client, interaction.guildId, {
        disableOnly: true,
        player,
        guildConfig: guildMusicConfig,
      });
      if (voiceChannelId) await clearVoiceChannelStatus(interaction.client, voiceChannelId);
      return interaction.editReply({ content: 'Stopped playback and cleared the queue (staying in voice for 24/7 mode).' });
    }

    await player.destroy('StoppedByUser');
    return interaction.editReply({ content: 'Stopped playback, cleared the queue, and left the voice channel.' });
  },
};
