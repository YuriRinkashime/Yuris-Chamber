import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { getColor } from '../config/bot.js';
import { logger } from '../utils/logger.js';
import { getActiveFilter, getFilterPreset } from './filters.js';

export const MUSIC_BUTTON_IDS = Object.freeze({
  PREV: 'music_prev',
  TOGGLE: 'music_toggle',
  SKIP: 'music_skip',
  STOP: 'music_stop',
  LOOP: 'music_loop',
  SHUFFLE: 'music_shuffle',
  AUTOPLAY: 'music_autoplay',
  LYRICS: 'music_lyrics',
  QUEUE: 'music_queue',
});

export function formatTrackDuration(ms) {
  const numeric = Number(ms);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0:00';
  const totalSeconds = Math.floor(numeric / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function buildProgressBar(positionMs, durationMs, isStream = false, size = 14) {
  if (isStream || !durationMs || durationMs <= 0) {
    return 'LIVE ▬▬▬▬▬▬▬▬▬▬▬▬▬▬';
  }
  const clamped = Math.min(Math.max(0, Number(positionMs) || 0), durationMs);
  const ratio = clamped / durationMs;
  const index = Math.min(size - 1, Math.max(0, Math.round(ratio * (size - 1))));
  const bar = `${'▬'.repeat(index)}●${'▬'.repeat(size - 1 - index)}`;
  return `\`${formatTrackDuration(clamped)}\` ${bar} \`${formatTrackDuration(durationMs)}\``;
}

function formatRepeatLabel(repeatMode) {
  if (repeatMode === 'track') return 'Loop: Track';
  if (repeatMode === 'queue') return 'Loop: Queue';
  return 'Loop: Off';
}

function formatRequester(requester) {
  if (!requester) return 'Unknown';
  if (typeof requester === 'string') return `<@${requester}>`;
  if (requester.id) return `<@${requester.id}>`;
  return requester.username || requester.tag || 'Unknown';
}

/**
 * Validate Discord ActionRow components before sending (AGENTS.md limits:
 * label <= 45 chars, customId <= 100 chars, description <= 100 chars).
 */
export function validateMusicComponents(rows) {
  if (!Array.isArray(rows) || rows.length > 5) {
    throw new Error('Discord messages support at most 5 action rows.');
  }
  for (const row of rows) {
    const json = typeof row?.toJSON === 'function' ? row.toJSON() : row;
    const components = json?.components ?? [];
    if (components.length > 5) {
      throw new Error('ActionRow cannot contain more than 5 components.');
    }
    for (const component of components) {
      if (component.label && component.label.length > 45) {
        throw new Error(`Component label exceeds 45 chars: ${component.label}`);
      }
      if (component.custom_id && component.custom_id.length > 100) {
        throw new Error(`Component customId exceeds 100 chars: ${component.custom_id}`);
      }
      if (Array.isArray(component.options)) {
        for (const option of component.options) {
          if (option.label && option.label.length > 45) {
            throw new Error(`Option label exceeds 45 chars: ${option.label}`);
          }
          if (option.description && option.description.length > 100) {
            throw new Error(`Option description exceeds 100 chars: ${option.description}`);
          }
        }
      }
    }
  }
  return rows;
}

export function buildControlPanelButtons(player, { disabled = false, autoplay = false } = {}) {
  const paused = Boolean(player?.paused);
  const repeatMode = player?.repeatMode || 'off';
  const isAutoplay = Boolean(autoplay || player?.getData?.('autoplay'));

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.PREV)
      .setLabel('Prev')
      .setEmoji('⏮️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.TOGGLE)
      .setLabel(paused ? 'Resume' : 'Pause')
      .setEmoji(paused ? '▶️' : '⏸️')
      .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Primary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.SKIP)
      .setLabel('Skip')
      .setEmoji('⏭️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.STOP)
      .setLabel('Stop')
      .setEmoji('⏹️')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.LOOP)
      .setLabel(formatRepeatLabel(repeatMode))
      .setEmoji('🔁')
      .setStyle(repeatMode !== 'off' ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(disabled),
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.SHUFFLE)
      .setLabel('Shuffle')
      .setEmoji('🔀')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.AUTOPLAY)
      .setLabel(isAutoplay ? 'Autoplay: On' : 'Autoplay')
      .setEmoji('✨')
      .setStyle(isAutoplay ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.LYRICS)
      .setLabel('Lyrics')
      .setEmoji('📜')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.QUEUE)
      .setLabel('Queue')
      .setEmoji('📋')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );

  return validateMusicComponents([row1, row2]);
}

export function buildNowPlayingEmbed(player, guildConfig = null) {
  const track = player?.queue?.current ?? null;
  const paused = Boolean(player?.paused);
  const repeatMode = player?.repeatMode || 'off';
  const activeFilterId = getActiveFilter(player);
  const filterPreset = getFilterPreset(activeFilterId);
  const autoplay = Boolean(player?.getData?.('autoplay') ?? guildConfig?.autoplay);
  const stay247 = Boolean(guildConfig?.stay247?.enabled);
  const queueLength = player?.queue?.tracks?.length ?? 0;
  const volume = player?.volume ?? guildConfig?.defaultVolume ?? 60;

  const badges = [
    `Vol: ${volume}%`,
    formatRepeatLabel(repeatMode),
    `Autoplay: ${autoplay ? 'On' : 'Off'}`,
    `24/7: ${stay247 ? 'On' : 'Off'}`,
  ];
  if (activeFilterId !== 'off' && filterPreset) {
    badges.push(`Filter: ${filterPreset.label}`);
  }

  const embed = new EmbedBuilder()
    .setColor(getColor(paused ? 'warning' : 'primary'));

  if (!track) {
    embed
      .setTitle('Music Player · Idle')
      .setDescription('No track is currently playing. Use `/play` to add music.')
      .addFields({ name: 'Status', value: badges.join(' · '), inline: false });
    return embed;
  }

  const info = track.info || {};
  const safeTitle = String(info.title || 'Unknown Track').slice(0, 180);
  const safeAuthor = String(info.author || 'Unknown Artist').slice(0, 100);
  const titleLine = info.uri?.length <= 2048 && /^https?:\/\//i.test(info.uri)
    ? `**[${safeTitle}](${info.uri})**`
    : `**${safeTitle}**`;

  const progress = buildProgressBar(player.position, info.duration, info.isStream);

  embed
    .setTitle(paused ? 'Now Playing (Paused)' : 'Now Playing')
    .setDescription(`${titleLine}\nby ${safeAuthor}\n\n${progress}`)
    .addFields(
      { name: 'Requested by', value: String(formatRequester(track.requester)).slice(0, 1024), inline: true },
      { name: 'Up Next', value: `${queueLength} track${queueLength === 1 ? '' : 's'}`, inline: true },
      { name: 'Mode', value: badges.join(' · '), inline: false },
    );

  if (info.artworkUrl?.length <= 2048 && /^https?:\/\//i.test(info.artworkUrl) && URL.canParse(info.artworkUrl)) {
    embed.setThumbnail(info.artworkUrl);
  }

  return embed;
}

export function buildControlPanelPayload(player, guildConfig = null, { disabled = false } = {}) {
  const autoplay = Boolean(player?.getData?.('autoplay') ?? guildConfig?.autoplay);
  return {
    embeds: [buildNowPlayingEmbed(player, guildConfig)],
    components: buildControlPanelButtons(player, { disabled, autoplay }),
  };
}

export class ControlPanelTracker {
  constructor() {
    this.panels = new Map();
    this.pending = new Map();
  }

  get(guildId) {
    return this.panels.get(guildId) ?? null;
  }

  set(guildId, channelId, messageId) {
    this.panels.set(guildId, { channelId, messageId });
  }

  delete(guildId) {
    this.pending.delete(guildId);
    this.panels.delete(guildId);
  }

  async resolveChannel(client, channelId) {
    if (!client?.channels || !channelId) return null;
    const cached = client.channels.cache?.get?.(channelId);
    if (cached) return cached;
    if (typeof client.channels.fetch === 'function') {
      return client.channels.fetch(channelId).catch(() => null);
    }
    return null;
  }

  async retirePanel(client, guildId, { disableOnly = false } = {}) {
    this.pending.delete(guildId);
    const existing = this.panels.get(guildId);
    if (!existing) return;
    this.panels.delete(guildId);

    try {
      const channel = await this.resolveChannel(client, existing.channelId);
      const message = await channel?.messages?.fetch?.(existing.messageId).catch(() => null);
      if (!message) return;

      if (disableOnly) {
        const disabledButtons = buildControlPanelButtons(null, { disabled: true });
        await message.edit({ components: disabledButtons }).catch(() => {});
      } else {
        await message.delete().catch(async () => {
          const disabledButtons = buildControlPanelButtons(null, { disabled: true });
          await message.edit({ components: disabledButtons }).catch(() => {});
        });
      }
    } catch (error) {
      logger.debug(`Could not retire music control panel for guild ${guildId}: ${error?.message}`);
    }
  }

  async sendOrReplace(client, player, guildConfig = null) {
    if (!player?.guildId || !player?.textChannelId) return null;
    const { guildId, textChannelId } = player;
    const retiring = this.retirePanel(client, guildId);
    const token = Symbol();
    this.pending.set(guildId, token);
    try {
      await retiring;
      const channel = await this.resolveChannel(client, textChannelId);
      if (!channel?.send || this.pending.get(guildId) !== token) return null;

      const payload = buildControlPanelPayload(player, guildConfig);
      const message = await channel.send(payload).catch((error) => {
        logger.debug(`Failed to send music control panel in guild ${guildId}: ${error?.message}`);
        return null;
      });
      if (this.pending.get(guildId) !== token) {
        await message?.delete?.().catch(() => message.edit({ components: [] }).catch(() => {}));
        return null;
      }
      if (message?.id) this.set(guildId, textChannelId, message.id);
      return message;
    } finally {
      if (this.pending.get(guildId) === token) this.pending.delete(guildId);
    }
  }

  async refresh(client, player, guildConfig = null) {
    if (!player?.guildId) return false;
    const existing = this.panels.get(player.guildId);
    if (!existing) return false;

    const channel = await this.resolveChannel(client, existing.channelId);
    const message = await channel?.messages?.fetch?.(existing.messageId).catch(() => null);
    if (this.panels.get(player.guildId) !== existing) return false;
    if (!message || typeof message.edit !== 'function') {
      this.panels.delete(player.guildId);
      return false;
    }

    const payload = buildControlPanelPayload(player, guildConfig);
    await message.edit(payload).catch(() => {});
    return true;
  }
}

export async function updateVoiceChannelStatus(client, voiceChannelId, statusText) {
  if (!client?.rest || !voiceChannelId) return false;
  const clean = String(statusText || '').trim().slice(0, 120);
  try {
    await client.rest.put(`/channels/${voiceChannelId}/voice-status`, {
      body: { status: clean || null },
    });
    return true;
  } catch (error) {
    logger.debug(`Voice status update skipped for channel ${voiceChannelId}: ${error?.message}`);
    return false;
  }
}

export async function clearVoiceChannelStatus(client, voiceChannelId) {
  return updateVoiceChannelStatus(client, voiceChannelId, '');
}

export function buildQueueEmbed(player, requestedPage = 1, pageSize = 10) {
  const current = player?.queue?.current ?? null;
  const tracks = Array.isArray(player?.queue?.tracks) ? player.queue.tracks : [];
  pageSize = Math.max(1, Math.min(10, Math.floor(Number(pageSize) || 10)));
  const totalPages = Math.min(100, Math.max(1, Math.ceil(tracks.length / pageSize)));
  const page = Math.min(totalPages, Math.max(1, Math.floor(Number(requestedPage) || 1)));
  const start = (page - 1) * pageSize;
  const slice = tracks.slice(start, start + pageSize);

  const totalQueueMs = tracks.reduce((sum, track) => sum + (Number(track?.info?.duration) || 0), 0);
  const currentLine = current
    ? `**Now Playing:** ${String(current.info?.title || 'Unknown').slice(0, 120)} \`[${current.info?.isStream ? 'LIVE' : formatTrackDuration(current.info?.duration)}]\``
    : '**Now Playing:** Nothing';

  const queueLines = slice.length
    ? slice.map((track, idx) => {
        const position = start + idx + 1;
        const title = String(track?.info?.title || 'Unknown').slice(0, 90);
        const dur = track?.info?.isStream ? 'LIVE' : formatTrackDuration(track?.info?.duration);
        return `\`${position}.\` ${title} \`[${dur}]\``;
      })
    : ['*The queue is currently empty.*'];

  const embed = new EmbedBuilder()
    .setTitle('Music Queue')
    .setColor(getColor('primary'))
    .setDescription(`${currentLine}\n\n${queueLines.join('\n')}`)
    .addFields(
      { name: 'Tracks Queued', value: String(tracks.length), inline: true },
      { name: 'Queue Duration', value: formatTrackDuration(totalQueueMs), inline: true },
      { name: 'Loop', value: formatRepeatLabel(player?.repeatMode || 'off').replace('Loop: ', ''), inline: true },
    )
    .setFooter({ text: `Page ${page} of ${totalPages}` });

  return { embed, page, totalPages };
}
