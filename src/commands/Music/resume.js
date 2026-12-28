import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { checkMusicCommandAccess } from '../../music/helpers.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('resume')
    .setDescription('Resume the paused track')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const check = await checkMusicCommandAccess(interaction, {
      action: 'resume',
      requirePlayer: true,
      requireTrack: true,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    if (!player.paused) {
      return interaction.editReply({ content: 'Playback is not paused.' });
    }

    await player.resume();
    await music.panels.refresh(interaction.client, player, guildMusicConfig);
    return interaction.editReply({ content: 'Playback resumed.' });
  },
};
