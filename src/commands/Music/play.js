import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareMusicCommand, checkQueueAccess, searchNode } from '../../music/helpers.js';
import { buildErrorCard, truncateText } from '../../utils/componentsV2.js';
import { ExpiringMap } from '../../utils/expiringMap.js';
import { formatTrackDuration } from '../../music/controlPanel.js';
import { logger } from '../../utils/logger.js';

const suggestions = new ExpiringMap(256);
const pending = new ExpiringMap(256);

function trackChoice({ info }) {
  const title = String(info?.title || 'Unknown').slice(0, 65);
  const author = String(info?.author || '').slice(0, 25);
  return {
    name: author ? `${title} - ${author}` : title,
    value: info?.uri && info.uri.length <= 100 ? info.uri : `${title} ${author}`.trim(),
  };
}

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song or playlist from URL or search query')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('query')
      .setDescription('Song name or URL (YouTube, Spotify, SoundCloud, Apple Music, Deezer)')
      .setRequired(true)
      .setMaxLength(300)
      .setAutocomplete(true)),

  async autocomplete(i, client = i.client) {
    const query = i.options.getFocused().trim();
    const key = `${i.guildId}:${i.user?.id}`;
    pending.delete(key);
    const deadline = Math.min(Date.now(), i.createdTimestamp ?? Date.now()) + 2150;
    if (query.length < 3 || /^https?:\/\//i.test(query) || deadline <= Date.now() + 100) return [];
    let timer;
    try {
      const music = client?.music;
      if (!music?.useable) return [];
      const node = searchNode(music, i.guildId);
      if (!node) return [];
      const cached = suggestions.get(query);
      if (cached?.node === node) return cached.choices;
      const request = { expiresAt: deadline };
      pending.set(key, request);
      await delay(90);
      if (pending.get(key) !== request || !music.useable) return [];
      const result = await Promise.race([
        music.searchWithFallback(node, query, i.user, { deadline }),
        new Promise(resolve => { timer = setTimeout(resolve, deadline - Date.now()); }),
      ]);
      if (pending.get(key) !== request || !result?.tracks?.length) return [];
      const choices = result.tracks.slice(0, 8).map(trackChoice);
      suggestions.set(query, { node, choices, expiresAt: Date.now() + 15_000 });
      return choices;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  },

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;
    const check = await checkQueueAccess(interaction);
    if (!check.ok) return interaction.editReply(buildErrorCard('Playback unavailable', check.reason, 'Check your voice channel and retry /play.'));

    const { music, guildMusicConfig } = check;
    const query = String(interaction.options.getString('query', true) || '').trim();
    if (!query) {
      return interaction.editReply(
        buildErrorCard('No playable tracks', 'No tracks found for "".', 'Provide a song title, artist, or direct link.'),
      );
    }

    const existingPlayer = music.getPlayer?.(interaction.guildId) ?? null;
    let searchTarget = existingPlayer
      ?? (typeof music.getHealthyNodes === 'function' ? searchNode(music, interaction.guildId) : null);

    let preCreatedPlayer = null;
    if (!searchTarget && typeof music.getOrCreatePlayer === 'function') {
      try {
        preCreatedPlayer = await music.getOrCreatePlayer({
          guildId: interaction.guildId,
          voiceChannelId: check.voiceChannelId,
          textChannelId: interaction.channelId,
        });
        searchTarget = preCreatedPlayer;
      } catch (error) {
        logger.warn(`/play could not initialize player in guild ${interaction.guildId}: ${error?.message}`);
        return interaction.editReply(
          buildErrorCard(
            'Playback unavailable',
            error?.userMessage || error?.message || 'No audio nodes are currently ready.',
            'Try /reconnect or run /play again in a moment.',
          ),
        );
      }
    }

    if (!searchTarget) {
      return interaction.editReply(
        buildErrorCard('Playback unavailable', 'No audio nodes are currently ready.', 'Wait a moment and retry /play.'),
      );
    }

    let result;
    try {
      result = await music.searchWithFallback(searchTarget, query, interaction.user);
    } catch (error) {
      logger.warn(`/play search failed in guild ${interaction.guildId} for "${truncateText(query, 80)}": ${error?.message}`);
      result = { loadType: 'error', tracks: [], exception: { message: error?.message || 'Search failed.' } };
    }

    const tracks = Array.isArray(result?.tracks)
      ? result.tracks.filter((track) => track && typeof track === 'object')
      : [];

    if (!result || result.loadType === 'error' || result.loadType === 'empty' || tracks.length === 0) {
      const activePlayer = existingPlayer ?? preCreatedPlayer;
      if (activePlayer && !activePlayer.queue?.current && !guildMusicConfig?.stay247?.enabled) {
        music.scheduleIdleDisconnect?.(activePlayer.guildId);
      }
      const safeQuery = truncateText(query, 80, 'your query');
      if (result?.loadType === 'error') {
        return interaction.editReply(
          buildErrorCard(
            'No playable tracks',
            `Could not search for "${safeQuery}" right now. The audio node returned an error.`,
            'Check the spelling, retry in a moment, or try /search with title and artist.',
          ),
        );
      }
      return interaction.editReply(
        buildErrorCard(
          'No playable tracks',
          `No tracks found for "${safeQuery}".`,
          'Check the spelling, try /search with title and artist, or use a direct link.',
        ),
      );
    }

    let player;
    try {
      player = preCreatedPlayer ?? await music.getOrCreatePlayer({
        guildId: interaction.guildId,
        voiceChannelId: check.voiceChannelId,
        textChannelId: interaction.channelId,
      });
    } catch (error) {
      logger.warn(`/play failed to acquire player in guild ${interaction.guildId}: ${error?.message}`);
      return interaction.editReply(
        buildErrorCard(
          'Playback unavailable',
          error?.userMessage || error?.message || 'Could not connect to your voice channel.',
          'Check your voice channel or try /reconnect, then run /play again.',
        ),
      );
    }

    try {
      if (result.loadType === 'playlist') {
        await music.enqueue(player, tracks, guildMusicConfig);
        const playlistName = String(result.playlist?.title || result.playlist?.name || 'Playlist').slice(0, 120);
        return interaction.editReply({
          content: `Queued **${tracks.length}** tracks from **${playlistName}**.`,
        });
      }

      const track = tracks[0];
      const wasIdle = await music.enqueue(player, track, guildMusicConfig);

      const duration = track.info?.isStream ? 'LIVE' : formatTrackDuration(track.info?.duration);
      const fallbackNote = result.fallbackUsed === 'scsearch' ? ' *(via SoundCloud fallback)*' : '';
      return interaction.editReply({
        content: `${wasIdle ? 'Playing' : 'Queued'} **${String(track.info?.title || 'Track').slice(0, 120)}** \`[${duration}]\`${fallbackNote}`,
      });
    } catch (error) {
      logger.warn(`/play enqueue failed in guild ${interaction.guildId}: ${error?.message}`);
      if (!player.queue?.current && !guildMusicConfig?.stay247?.enabled) {
        music.scheduleIdleDisconnect?.(player.guildId);
      }
      return interaction.editReply(
        buildErrorCard(
          'Playback unavailable',
          error?.userMessage || error?.message || 'Could not start playback.',
          'Try /reconnect or run /play again in a moment.',
        ),
      );
    }
  },
};
