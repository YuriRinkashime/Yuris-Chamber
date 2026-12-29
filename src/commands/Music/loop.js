import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Set the repeat mode for playback')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('mode')
      .setDescription('Loop mode')
      .setRequired(true)
      .addChoices(
        { name: 'Off', value: 'off' },
        { name: 'Track', value: 'track' },
        { name: 'Queue', value: 'queue' },
      )),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'loop',
      requirePlayer: true,
      requireTrack: false,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    const mode = interaction.options.getString('mode', true);
    await player.setRepeatMode(mode);
    await music.panels.refresh(interaction.client, player, guildMusicConfig);

    const labels = { off: 'Off', track: 'Track', queue: 'Queue' };
    return interaction.editReply({ content: `Loop mode set to **${labels[mode] || mode}**.` });
  },
};
