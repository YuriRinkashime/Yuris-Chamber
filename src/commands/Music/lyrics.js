import { EmbedBuilder, InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { getColor } from '../../config/bot.js';
import { fetchLyrics } from '../../music/lyricsService.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('lyrics')
    .setDescription('Fetch lyrics for the current track or a custom search query')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('query')
      .setDescription('Optional song title / artist to search')
      .setMaxLength(150)),

  async execute(interaction) {
    await interaction.deferReply();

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
          content: result.reason || 'No lyrics found.',
        });
      }

      const header = [result.title, result.artist].filter(Boolean).join(' - ') || customQuery || 'Lyrics';
      const totalPages = result.pages.length;
      const body = result.pages[0] || '';
      const suffix = totalPages > 1 ? `\n\n*(Showing page 1 of ${totalPages})*` : '';

      const embed = new EmbedBuilder()
        .setTitle(`Lyrics: ${header}`.slice(0, 256))
        .setColor(getColor('primary'))
        .setDescription(`${body}${suffix}`.slice(0, 4096))
        .setFooter({ text: `Page 1 of ${totalPages}` });

      return interaction.editReply({ embeds: [embed] });
    } catch (error) {
      if (error?.code === 'LYRICS_TIMEOUT') {
        return interaction.editReply({ content: 'Lyrics lookup timed out. Please try again shortly.' });
      }
      if (error?.code === 'LYRICS_RESPONSE_TOO_LARGE') {
        return interaction.editReply({ content: 'Lyrics response was too large to process.' });
      }
      return interaction.editReply({ content: 'Could not fetch lyrics right now. Please try again later.' });
    }
  },
};
