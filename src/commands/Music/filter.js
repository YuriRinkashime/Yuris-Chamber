import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { FILTER_PRESET_CHOICES, applyFilterPreset } from '../../music/filters.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('filter')
    .setDescription('Apply an audio filter preset to the current playback')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('preset')
      .setDescription('Audio filter preset to apply')
      .setRequired(true)
      .addChoices(...FILTER_PRESET_CHOICES)),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'filter',
      requirePlayer: true,
      requireTrack: true,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    const presetName = interaction.options.getString('preset', true);
    const preset = await applyFilterPreset(player, presetName);
    await music.panels.refresh(interaction.client, player, guildMusicConfig);

    return interaction.editReply({
      content: preset.id === 'off'
        ? 'Cleared all audio filters.'
        : `Applied audio filter **${preset.label}** (${preset.description}).`,
    });
  },
};
