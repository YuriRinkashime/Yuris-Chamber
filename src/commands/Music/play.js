import { InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { checkMusicCommandAccess } from '../../music/helpers.js';
import { formatTrackDuration } from '../../music/controlPanel.js';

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

  async autocomplete(interaction, client) {
    const focused = interaction.options.getFocused().trim();
    if (!focused || focused.length < 2 || /^https?:\/\//i.test(focused)) {
      return interaction.respond([]);
    }

    const music = client?.music;
    if (!music?.useable) {
      return interaction.respond([]);
    }

    const node = music.getHealthyNodes()[0];
    if (!node || typeof node.search !== 'function') {
      return interaction.respond([]);
    }

    try {
      const result = await music.searchWithFallback(node, focused, interaction.user);
      const choices = (result.tracks || []).slice(0, 5).map((track) => {
        const title = String(track.info?.title || 'Unknown').slice(0, 65);
        const author = String(track.info?.author || '').slice(0, 25);
        const label = author ? `${title} - ${author}` : title;
        const value = track.info?.uri && track.info.uri.length <= 100
          ? track.info.uri
          : `${title} ${author}`.trim().slice(0, 100);
        return {
          name: label.slice(0, 100),
          value,
        };
      });
      return interaction.respond(choices);
    } catch {
      return interaction.respond([]);
    }
  },

  async execute(interaction) {
    await interaction.deferReply();

    const check = await checkMusicCommandAccess(interaction, {
      action: 'play',
      requirePlayer: false,
      requireVoiceChannel: true,
      requireDj: false,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const voiceChannel = interaction.member?.voice?.channel;
    const botMember = interaction.guild?.members?.me;
    if (voiceChannel && botMember && typeof voiceChannel.permissionsFor === 'function') {
      const perms = voiceChannel.permissionsFor(botMember);
      if (perms && (!perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak))) {
        return interaction.editReply({
          content: 'I need **Connect** and **Speak** permissions in your voice channel.',
        });
      }
    }

    const { music, guildMusicConfig } = check;
    const query = interaction.options.getString('query', true).trim();
    const player = await music.getOrCreatePlayer({
      guildId: interaction.guildId,
      voiceChannelId: interaction.member.voice.channelId,
      textChannelId: interaction.channelId,
    });

    const result = await music.searchWithFallback(player, query, interaction.user);
    if (!result || result.loadType === 'error' || result.loadType === 'empty' || !result.tracks?.length) {
      const detail = result?.exception?.message ? ` (${result.exception.message})` : '';
      return interaction.editReply({
        content: `No playable tracks found for **${query.slice(0, 100)}**${detail}.`,
      });
    }

    const wasIdle = !player.playing && !player.paused && !player.queue.current;

    if (result.loadType === 'playlist') {
      await player.queue.add(result.tracks);
      const playlistName = result.playlist?.title || result.playlist?.name || 'Playlist';
      if (wasIdle) {
        await player.play();
      } else {
        await music.panels.refresh(interaction.client, player, guildMusicConfig);
      }
      return interaction.editReply({
        content: `Queued **${result.tracks.length}** tracks from **${playlistName.slice(0, 120)}**.`,
      });
    }

    const track = result.tracks[0];
    await player.queue.add(track);
    if (wasIdle) {
      await player.play();
    } else {
      await music.panels.refresh(interaction.client, player, guildMusicConfig);
    }

    const duration = track.info?.isStream ? 'LIVE' : formatTrackDuration(track.info?.duration);
    const fallbackNote = result.fallbackUsed === 'scsearch' ? ' *(via SoundCloud fallback)*' : '';
    return interaction.editReply({
      content: `${wasIdle ? 'Playing' : 'Queued'} **${String(track.info?.title || 'Track').slice(0, 120)}** \`[${duration}]\`${fallbackNote}`,
    });
  },
};
