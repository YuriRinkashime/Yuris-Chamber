import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Pause the currently playing track')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'pause',
      requirePlayer: true,
      requireTrack: true,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    if (player.paused) {
      return interaction.editReply({ content: 'Playback is already paused.' });
    }

    await player.pause();
    music.panels.stopAutoTick?.(interaction.guildId);
    await music.panels.refresh(interaction.client, player, guildMusicConfig);
    return interaction.editReply({ content: 'Playback paused.' });
  },
};
