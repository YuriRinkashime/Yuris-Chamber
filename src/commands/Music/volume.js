import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { MAX_VOLUME, MIN_VOLUME, clampVolume, updateGuildMusicConfig } from '../../music/musicState.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Set the playback volume (0-100)')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((option) => option
      .setName('level')
      .setDescription('Volume percentage between 0 and 100')
      .setRequired(true)
      .setMinValue(MIN_VOLUME)
      .setMaxValue(MAX_VOLUME)),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'volume',
      requirePlayer: true,
      requireTrack: false,
      requireVoiceChannel: true,
      requireDj: false,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player } = check;
    const level = clampVolume(interaction.options.getInteger('level', true));
    await player.setVolume(level);
    if (player.volume !== level) player.volume = level;

    const updatedConfig = interaction.client?.db
      ? await updateGuildMusicConfig(interaction.client.db, interaction.guildId, { defaultVolume: level })
      : { ...(check.guildMusicConfig || {}), defaultVolume: level };

    await music.panels.refresh(interaction.client, player, updatedConfig);
    return interaction.editReply({ content: `Volume set to **${level}%**.` });
  },
};
