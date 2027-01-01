import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareMusicCommand, checkQueueAccess, searchNode } from '../../music/helpers.js';
import { buildErrorCard } from '../../utils/componentsV2.js';
import { ExpiringMap } from '../../utils/expiringMap.js';
import { formatTrackDuration } from '../../music/controlPanel.js';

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
    const query = interaction.options.getString('query', true).trim();
    const player = await music.getOrCreatePlayer({
      guildId: interaction.guildId,
      voiceChannelId: check.voiceChannelId,
      textChannelId: interaction.channelId,
    });

    const result = await music.searchWithFallback(player, query, interaction.user);
    if (!result || result.loadType === 'error' || result.loadType === 'empty' || !result.tracks?.length) {
      if (!player.queue.current && !guildMusicConfig?.stay247?.enabled) music.scheduleIdleDisconnect(player.guildId);
      return interaction.editReply(buildErrorCard('No playable tracks', 'The audio node returned no matches.', 'Try /search with the title and artist or use a direct link.'));
    }

    if (result.loadType === 'playlist') {
      await music.enqueue(player, result.tracks, guildMusicConfig);
      const playlistName = result.playlist?.title || result.playlist?.name || 'Playlist';
      return interaction.editReply({
        content: `Queued **${result.tracks.length}** tracks from **${playlistName.slice(0, 120)}**.`,
      });
    }

    const track = result.tracks[0];
    const wasIdle = await music.enqueue(player, track, guildMusicConfig);

    const duration = track.info?.isStream ? 'LIVE' : formatTrackDuration(track.info?.duration);
    const fallbackNote = result.fallbackUsed === 'scsearch' ? ' *(via SoundCloud fallback)*' : '';
    return interaction.editReply({
      content: `${wasIdle ? 'Playing' : 'Queued'} **${String(track.info?.title || 'Track').slice(0, 120)}** \`[${duration}]\`${fallbackNote}`,
    });
  },
};
