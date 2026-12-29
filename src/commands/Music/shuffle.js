import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('shuffle')
    .setDescription('Shuffle the upcoming tracks in the queue')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'shuffle',
      requirePlayer: true,
      requireTrack: false,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    if ((player.queue?.tracks?.length ?? 0) < 2) {
      return interaction.editReply({ content: 'Add at least 2 tracks to the queue before shuffling.' });
    }

    const count = await player.queue.shuffle();
    await music.panels.refresh(interaction.client, player, guildMusicConfig);
    return interaction.editReply({ content: `Shuffled **${count}** queued tracks.` });
  },
};
