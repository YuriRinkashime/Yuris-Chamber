import { EmbedBuilder, MessageFlags } from 'discord.js';
import { getColor } from '../../../config/bot.js';
import { buildErrorCard, extractV2InteractiveComponents } from '../../../utils/componentsV2.js';
import {
  MUSIC_BUTTON_IDS,
  buildQueuePayload,
  clearVoiceChannelStatus,
} from '../../../music/controlPanel.js';
import { checkMusicCommandAccess, getNextRepeatMode, musicError } from '../../../music/helpers.js';
import { FETCH_FAILED_MESSAGE, NO_LYRICS_MESSAGE, fetchLyrics } from '../../../music/lyricsService.js';
import { updateGuildMusicConfig } from '../../../music/musicState.js';

function ephemeralError(interaction, content) {
  const payload = musicError(content);
  return interaction.deferred ? interaction.followUp(payload).catch(() => {}) : interaction.reply(payload);
}

function makeControlButton(name, action, { requireTrack = true, handler }) {
  return {
    name,
    async execute(interaction) {
      let feedback;
      try {
        const check = await checkMusicCommandAccess(interaction, {
          action,
          requirePlayer: true,
          requireTrack,
          requireVoiceChannel: true,
          requireDj: true,
          deferUpdate: true,
        });
        if (!check.ok) return ephemeralError(interaction, check.reason);
        feedback = await handler(interaction, check);
      } catch (error) {
        // editReply after deferUpdate would overwrite the public panel.
        if (!interaction.deferred) throw error;
        return ephemeralError(interaction, 'Could not update playback. Please try again.');
      }
      if (feedback) {
        await interaction.followUp({ content: feedback, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    },
  };
}

export default [
  makeControlButton(MUSIC_BUTTON_IDS.PREV, 'prev', {
    requireTrack: false,
    async handler(interaction, { music, player, guildMusicConfig }) {
      const prev = await player.queue.shiftPrevious();
      if (!prev) {
        return 'There is no previous track to return to.';
      }
      await player.play({ clientTrack: prev });
      await music.panels.refresh(interaction.client, player, guildMusicConfig);
      return null;
    },
  }),

  makeControlButton(MUSIC_BUTTON_IDS.TOGGLE, 'toggle', {
    requireTrack: true,
    async handler(interaction, { music, player, guildMusicConfig }) {
      if (player.paused) {
        await player.resume();
      } else {
        await player.pause();
      }
      await music.panels.refresh(interaction.client, player, guildMusicConfig);
      return null;
    },
  }),

  makeControlButton(MUSIC_BUTTON_IDS.SKIP, 'skip', {
    requireTrack: true,
    async handler(interaction, { player }) {
      if ((player.queue?.tracks?.length ?? 0) > 0) {
        await player.skip();
      } else {
        await player.stopPlaying(false, true);
      }
      return null;
    },
  }),

  makeControlButton(MUSIC_BUTTON_IDS.STOP, 'stop', {
    requireTrack: false,
    async handler(interaction, { music, player, guildMusicConfig }) {
      const voiceChannelId = player.voiceChannelId;
      if (guildMusicConfig?.stay247?.enabled) {
        await player.stopPlaying(true, false);
        await music.panels.retirePanel(interaction.client, interaction.guildId, {
          disableOnly: true,
          player,
          guildConfig: guildMusicConfig,
        });
        if (voiceChannelId) await clearVoiceChannelStatus(interaction.client, voiceChannelId);
      } else {
        await player.destroy('StoppedByButton');
      }
      return null;
    },
  }),

  makeControlButton(MUSIC_BUTTON_IDS.LOOP, 'loop', {
    requireTrack: false,
    async handler(interaction, { music, player, guildMusicConfig }) {
      const nextMode = getNextRepeatMode(player.repeatMode || 'off');
      await player.setRepeatMode(nextMode);
      await music.panels.refresh(interaction.client, player, guildMusicConfig);
      return null;
    },
  }),

  makeControlButton(MUSIC_BUTTON_IDS.SHUFFLE, 'shuffle', {
    requireTrack: false,
    async handler(interaction, { music, player, guildMusicConfig }) {
      if ((player.queue?.tracks?.length ?? 0) < 2) {
        return 'Add at least 2 tracks to the queue before shuffling.';
      }
      await player.queue.shuffle();
      await music.panels.refresh(interaction.client, player, guildMusicConfig);
      return null;
    },
  }),

  makeControlButton(MUSIC_BUTTON_IDS.AUTOPLAY, 'autoplay', {
    requireTrack: false,
    async handler(interaction, { music, player, guildMusicConfig }) {
      const current = Boolean(player.getData?.('autoplay') ?? guildMusicConfig?.autoplay);
      const next = !current;
      const updated = interaction.client?.db
        ? await updateGuildMusicConfig(interaction.client.db, interaction.guildId, { autoplay: next })
        : { ...(guildMusicConfig || {}), autoplay: next };
      player.setData?.('autoplay', next);
      await music.panels.refresh(interaction.client, player, updated);
      return null;
    },
  }),

  {
    name: MUSIC_BUTTON_IDS.LYRICS,
    async execute(interaction) {
      const check = await checkMusicCommandAccess(interaction, {
        action: 'lyrics',
        requirePlayer: true,
        requireTrack: true,
        requireVoiceChannel: false,
        requireDj: false,
      });
      if (!check.ok) {
        return ephemeralError(interaction, check.reason);
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const track = check.player.queue.current;

      try {
        const result = await fetchLyrics({
          title: track.info?.title || '',
          author: track.info?.author || '',
          durationSec: track.info?.duration ? track.info.duration / 1000 : null,
        });

        if (!result.found) {
          return interaction.editReply({ content: result.reason || NO_LYRICS_MESSAGE });
        }

        const header = [result.title, result.artist].filter(Boolean).join(' - ') || track.info?.title || 'Lyrics';
        const totalPages = result.pages.length;
        const suffix = totalPages > 1 ? `\n\n*(Page 1 of ${totalPages}. Use /lyrics page to read more.)*` : '';
        const embed = new EmbedBuilder()
          .setTitle(`Lyrics: ${header}`.slice(0, 256))
          .setColor(getColor('primary'))
          .setDescription(`${result.pages[0]}${suffix}`.slice(0, 4096))
          .setFooter({ text: `Page 1 of ${totalPages}` });

        return interaction.editReply({ embeds: [embed] });
      } catch {
        return interaction.editReply({ content: FETCH_FAILED_MESSAGE });
      }
    },
  },

  {
    name: 'music_queue_page',
    async execute(i, client, [page]) {
      const valid = /^[1-9]\d*$/.test(page) && Number(page) <= 100;
      if (!valid || (i.message?.components && !extractV2InteractiveComponents(i.message)
        .some(button => button.custom_id === i.customId && !button.disabled))) {
        return i.reply(buildErrorCard('Page unavailable', 'The queue has changed.', 'Open /queue again.', { ephemeral: true }));
      }
      const check = await checkMusicCommandAccess(i, { action: 'queue', requireVoiceChannel: false, requireDj: false });
      if (!check.ok) return i.reply(buildErrorCard('Queue unavailable', check.reason, 'Try /queue when playback resumes.', { ephemeral: true }));
      const { components, flags, allowedMentions } = buildQueuePayload(check.player, Number(page), 10, { edit: true });
      return i.update({ components, flags, allowedMentions });
    },
  },
  {
    name: MUSIC_BUTTON_IDS.QUEUE,
    async execute(interaction, _client, args = []) {
      const check = await checkMusicCommandAccess(interaction, {
        action: 'queue',
        requirePlayer: true,
        requireTrack: false,
        requireVoiceChannel: false,
        requireDj: false,
      });
      if (!check.ok) {
        return ephemeralError(interaction, check.reason);
      }

      const page = Number(args[0]) || 1;
      const { components, flags, allowedMentions } = buildQueuePayload(check.player, page, 10, { ephemeral: true });
      return interaction.reply({ components, flags, allowedMentions });
    },
  },
];
