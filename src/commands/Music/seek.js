import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess, parseSeekTime } from '../../music/helpers.js';
import { formatTrackDuration } from '../../music/controlPanel.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Seek to a specific timestamp in the current track')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('time')
      .setDescription('Target time in mm:ss, hh:mm:ss, or seconds (e.g. 1:30 or 90)')
      .setRequired(true)
      .setMaxLength(16)),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'seek',
      requirePlayer: true,
      requireTrack: true,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    const track = player.queue.current;
    if (track.info?.isStream || track.info?.isSeekable === false) {
      return interaction.editReply({ content: 'This track cannot be seeked.' });
    }

    const rawTime = interaction.options.getString('time', true);
    const targetMs = parseSeekTime(rawTime);
    if (targetMs === null) {
      return interaction.editReply({
        content: 'Invalid time format. Use `mm:ss` (e.g. `1:30`) or seconds (e.g. `90`).',
      });
    }

    const duration = Number(track.info?.duration) || 0;
    if (duration > 0 && targetMs >= duration) {
      return interaction.editReply({
        content: `Timestamp must be shorter than the track duration (\`${formatTrackDuration(duration)}\`).`,
      });
    }

    await player.seek(targetMs);
    await music.panels.refresh(interaction.client, player, guildMusicConfig);
    return interaction.editReply({
      content: `Seeked to \`${formatTrackDuration(targetMs)}\`.`,
    });
  },
};
