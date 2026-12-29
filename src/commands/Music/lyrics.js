import { prepareMusicCommand } from '../../music/helpers.js';
import { EmbedBuilder, InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { getColor } from '../../config/bot.js';
import { FETCH_FAILED_MESSAGE, NO_LYRICS_MESSAGE, fetchLyrics } from '../../music/lyricsService.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('lyrics')
    .setDescription('Fetch lyrics for the current track or a custom search query')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('query')
      .setDescription('Optional song title / artist to search')
      .setMaxLength(150))
    .addIntegerOption(option => option
      .setName('page')
      .setDescription('Lyrics page number')
      .setMinValue(1)
      .setMaxValue(100)),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const customQuery = interaction.options.getString('query')?.trim() || '';
    const player = interaction.client.music?.getPlayer?.(interaction.guildId) ?? null;
    const current = player?.queue?.current ?? null;

    if (!customQuery && !current) {
      return interaction.editReply({
        content: 'Nothing is playing right now. Provide a `query` to search for lyrics.',
      });
    }

    try {
      const result = customQuery
        ? await fetchLyrics({ query: customQuery })
        : await fetchLyrics({
            title: current.info?.title || '',
            author: current.info?.author || '',
            durationSec: current.info?.duration ? current.info.duration / 1000 : null,
          });

      if (!result.found) {
        return interaction.editReply({
          content: result.reason || NO_LYRICS_MESSAGE,
        });
      }

      const header = [result.title, result.artist].filter(Boolean).join(' - ') || customQuery || 'Lyrics';
      const totalPages = result.pages.length;
      const page = Math.max(1, Math.min(interaction.options.getInteger('page') ?? 1, totalPages));

      const embed = new EmbedBuilder()
        .setTitle(`Lyrics: ${header}`.slice(0, 256))
        .setColor(getColor('primary'))
        .setDescription(result.pages[page - 1])
        .setFooter({ text: `Page ${page} of ${totalPages}` });

      return interaction.editReply({ embeds: [embed] });
    } catch (error) {
      if (error?.code === 'LYRICS_RESPONSE_TOO_LARGE') {
        return interaction.editReply({ content: 'Lyrics response was too large to process.' });
      }
      return interaction.editReply({ content: FETCH_FAILED_MESSAGE });
    }
  },
};
