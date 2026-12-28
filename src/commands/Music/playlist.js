import { EmbedBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { getColor } from '../../config/bot.js';
import { checkMusicCommandAccess } from '../../music/helpers.js';
import {
  MAX_PLAYLISTS_PER_USER,
  MAX_TRACKS_PER_PLAYLIST,
  deleteUserPlaylist,
  getUserPlaylist,
  getUserPlaylists,
  saveUserPlaylist,
} from '../../music/musicState.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('playlist')
    .setDescription('Manage your personal music playlists')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) => sub
      .setName('save')
      .setDescription('Save the current track and queue as a personal playlist')
      .addStringOption((option) => option
        .setName('name')
        .setDescription('Playlist name (up to 50 characters)')
        .setRequired(true)
        .setMaxLength(50)))
    .addSubcommand((sub) => sub
      .setName('load')
      .setDescription('Load one of your saved playlists into the queue')
      .addStringOption((option) => option
        .setName('name')
        .setDescription('Name of the playlist to load')
        .setRequired(true)
        .setMaxLength(50)))
    .addSubcommand((sub) => sub
      .setName('list')
      .setDescription('List all of your saved playlists'))
    .addSubcommand((sub) => sub
      .setName('delete')
      .setDescription('Delete one of your saved playlists')
      .addStringOption((option) => option
        .setName('name')
        .setDescription('Name of the playlist to delete')
        .setRequired(true)
        .setMaxLength(50))),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand(true);

    if (sub === 'list') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const playlists = await getUserPlaylists(interaction.client.db, interaction.user.id);
      const entries = Object.values(playlists);
      if (entries.length === 0) {
        return interaction.editReply({
          content: 'You do not have any saved playlists yet. Use `/playlist save <name>` while music is playing.',
        });
      }

      const lines = entries
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map((pl, idx) => `\`${idx + 1}.\` **${pl.name}** — ${pl.tracks.length} track${pl.tracks.length === 1 ? '' : 's'}`);

      const embed = new EmbedBuilder()
        .setTitle(`Your Playlists (${entries.length}/${MAX_PLAYLISTS_PER_USER})`)
        .setColor(getColor('primary'))
        .setDescription(lines.join('\n'));

      return interaction.editReply({ embeds: [embed] });
    }

    if (sub === 'delete') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const name = interaction.options.getString('name', true).trim();
      const deleted = await deleteUserPlaylist(interaction.client.db, interaction.user.id, name);
      if (!deleted) {
        return interaction.editReply({ content: `Playlist **${name}** was not found.` });
      }
      return interaction.editReply({ content: `Deleted playlist **${name}**.` });
    }

    if (sub === 'save') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const name = interaction.options.getString('name', true).trim();
      const player = interaction.client.music?.getPlayer?.(interaction.guildId) ?? null;
      const tracks = [
        ...(player?.queue?.current ? [player.queue.current] : []),
        ...(player?.queue?.tracks || []),
      ];

      if (tracks.length === 0) {
        return interaction.editReply({
          content: 'There are no active or queued tracks to save.',
        });
      }

      try {
        const result = await saveUserPlaylist(interaction.client.db, interaction.user.id, name, tracks);
        const capNote = result.truncatedCount > 0
          ? ` (capped at ${MAX_TRACKS_PER_PLAYLIST}; ${result.truncatedCount} extra track(s) omitted)`
          : '';
        return interaction.editReply({
          content: `Saved playlist **${result.playlist.name}** with **${result.playlist.tracks.length}** track(s)${capNote}.`,
        });
      } catch (error) {
        if (error?.code === 'PLAYLIST_LIMIT_REACHED' || error?.code === 'INVALID_PLAYLIST_NAME' || error?.code === 'EMPTY_PLAYLIST') {
          return interaction.editReply({ content: error.message });
        }
        throw error;
      }
    }

    if (sub === 'load') {
      await interaction.deferReply();
      const name = interaction.options.getString('name', true).trim();

      const check = await checkMusicCommandAccess(interaction, {
        action: 'play',
        requirePlayer: false,
        requireTrack: false,
        requireVoiceChannel: true,
        requireDj: false,
      });
      if (!check.ok) {
        return interaction.editReply({ content: check.reason });
      }

      const saved = await getUserPlaylist(interaction.client.db, interaction.user.id, name);
      if (!saved || !saved.tracks?.length) {
        return interaction.editReply({ content: `Playlist **${name}** was not found or has no tracks.` });
      }

      const { music, guildMusicConfig } = check;
      const player = await music.getOrCreatePlayer({
        guildId: interaction.guildId,
        voiceChannelId: interaction.member.voice.channelId,
        textChannelId: interaction.channelId,
      });

      const resolved = [];
      for (const item of saved.tracks) {
        const query = item.uri || `${item.author} ${item.title}`.trim();
        const search = await music.searchWithFallback(player, query, interaction.user);
        if (search?.tracks?.length) {
          resolved.push(search.tracks[0]);
        }
      }

      if (resolved.length === 0) {
        return interaction.editReply({
          content: `Could not resolve any tracks from playlist **${saved.name}**.`,
        });
      }

      const wasIdle = !player.playing && !player.paused && !player.queue.current;
      await player.queue.add(resolved);
      if (wasIdle) {
        await player.play();
      } else {
        await music.panels.refresh(interaction.client, player, guildMusicConfig);
      }

      return interaction.editReply({
        content: `Loaded **${resolved.length}/${saved.tracks.length}** tracks from playlist **${saved.name}**.`,
      });
    }

    return interaction.reply({ content: 'Unknown playlist action.', flags: MessageFlags.Ephemeral });
  },
};
