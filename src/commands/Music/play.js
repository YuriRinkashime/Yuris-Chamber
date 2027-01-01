import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareMusicCommand, checkQueueAccess, searchNode } from '../../music/helpers.js';
import { buildErrorCard, truncateText } from '../../utils/componentsV2.js';
import { ExpiringMap } from '../../utils/expiringMap.js';
import { formatTrackDuration } from '../../music/controlPanel.js';
import {
  MUSIC_SEARCH_SOURCES,
  MUSIC_SOURCE_CHOICES,
  describeUrlSource,
  parseHttpUrl,
} from '../../music/musicManager.js';
import { logger } from '../../utils/logger.js';

const suggestions = new ExpiringMap(256);
const pending = new ExpiringMap(256);
const TRACKING_QUERY_PARAMS = ['si', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'feature', 'pp'];

function trackChoice({ info }) {
  const title = String(info?.title || 'Unknown').slice(0, 65);
  const author = String(info?.author || '').slice(0, 25);
  return {
    name: author ? `${title} - ${author}` : title,
    value: info?.uri && info.uri.length <= 100 ? info.uri : `${title} ${author}`.trim(),
  };
}

function buildUrlAutocompleteChoice(rawUrl) {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return [];
  let value = rawUrl;
  if (value.length > 100) {
    const cleaned = new URL(parsed.toString());
    for (const param of TRACKING_QUERY_PARAMS) cleaned.searchParams.delete(param);
    const candidate = cleaned.toString();
    if (candidate.length > 100) return [];
    value = candidate;
  }
  return [{
    name: truncateText(`🔗 ${value}`, 100, value.slice(0, 100)),
    value,
  }];
}

function resolveSourceOption(options) {
  const raw = options?.getString?.('source');
  return raw && Object.hasOwn(MUSIC_SEARCH_SOURCES, raw) ? raw : 'auto';
}

function formatFallbackNote(fallbackUsed) {
  if (fallbackUsed === 'scsearch') return ' *(via SoundCloud fallback)*';
  if (fallbackUsed === 'ytmsearch') return ' *(via YouTube Music fallback)*';
  if (fallbackUsed === 'ytsearch') return ' *(via YouTube fallback)*';
  if (fallbackUsed === 'spotify_oembed') return ' *(via Spotify track lookup)*';
  return '';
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
      .setAutocomplete(true))
    .addStringOption((option) => option
      .setName('source')
      .setDescription('Preferred search source (optional; ignored for direct links)')
      .setRequired(false)
      .addChoices(...MUSIC_SOURCE_CHOICES)),

  async autocomplete(i, client = i.client) {
    const query = i.options.getFocused().trim();
    const key = `${i.guildId}:${i.user?.id}`;
    pending.delete(key);
    const deadline = Math.min(Date.now(), i.createdTimestamp ?? Date.now()) + 2150;
    if (parseHttpUrl(query)) {
      return buildUrlAutocompleteChoice(query);
    }
    if (query.length < 3 || /^https?:\/\//i.test(query) || deadline <= Date.now() + 100) return [];
    let timer;
    try {
      const music = client?.music;
      if (!music?.useable) return [];
      const node = searchNode(music, i.guildId);
      if (!node) return [];
      const source = resolveSourceOption(i.options);
      const cacheKey = `${source}:${query}`;
      const cached = suggestions.get(cacheKey);
      if (cached?.node === node) return cached.choices;
      const request = { expiresAt: deadline };
      pending.set(key, request);
      await delay(90);
      if (pending.get(key) !== request || !music.useable) return [];
      const result = await Promise.race([
        music.searchWithFallback(node, query, i.user, { deadline, source }),
        new Promise(resolve => { timer = setTimeout(resolve, deadline - Date.now()); }),
      ]);
      if (pending.get(key) !== request || !result?.tracks?.length) return [];
      const choices = result.tracks.slice(0, 8).map(trackChoice);
      suggestions.set(cacheKey, { node, choices, expiresAt: Date.now() + 15_000 });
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
    const source = resolveSourceOption(interaction.options);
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
      result = await music.searchWithFallback(searchTarget, query, interaction.user, { source });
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
      if (result?.unsupportedSource) {
        const sourceLabel = result.sourceLabel || describeUrlSource(query);
        return interaction.editReply(
          buildErrorCard(
            'Unsupported link source',
            `The current audio node doesn't support **${sourceLabel}** links (or this link could not be loaded).`,
            'Try searching by song title and artist, or choose another source option.',
          ),
        );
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
      const fallbackNote = formatFallbackNote(result.fallbackUsed);
      const safeTitle = String(track.info?.title || 'Track').slice(0, 120);
      if (wasIdle) {
        return interaction.editReply({
          content: `Now Playing **${safeTitle}** \`[${duration}]\`${fallbackNote}`,
        });
      }
      const queuePos = Math.max(1, player.queue?.tracks?.length ?? 1);
      return interaction.editReply({
        content: `Added **${safeTitle}** to queue (#${queuePos}) \`[${duration}]\`${fallbackNote}`,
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
