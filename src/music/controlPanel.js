import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { scheduleInterval } from '../utils/taskTimers.js';
import {
  buildV2Payload,
  createContainer,
  extractV2InteractiveComponents,
  isLegacyV2EditError,
  isValidHttpsUrl,
  section,
  separator,
  textDisplay,
  thumbnail,
  truncateText,
  validateV2Components,
} from '../utils/componentsV2.js';
import { getActiveFilter, getFilterPreset } from './filters.js';

export const PANEL_TICK_INTERVAL_MS = 15_000;
export const PANEL_TICK_MIN_GAP_MS = 3_000;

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
  VOL_DOWN: 'music_vol_down',
  VOL_UP: 'music_vol_up',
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

function isValidLinkUrl(url) {
  return typeof url === 'string' && url.length <= 2048 && /^https?:\/\//i.test(url) && URL.canParse(url);
}

/**
 * Validate Discord components (both legacy ActionRow arrays and Components V2 trees)
 * before sending (AGENTS.md limits: label <= 45, customId <= 100, description <= 100,
 * <= 40 total components, <= 4000 total TextDisplay chars).
 */
export function validateMusicComponents(components) {
  if (!Array.isArray(components)) {
    throw new Error('Components must be an array.');
  }
  return validateV2Components(components);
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
  );

  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.QUEUE)
      .setLabel('Queue')
      .setEmoji('📋')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.VOL_DOWN)
      .setLabel('Vol -')
      .setEmoji('🔉')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(MUSIC_BUTTON_IDS.VOL_UP)
      .setLabel('Vol +')
      .setEmoji('🔊')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );

  return validateMusicComponents([row1, row2, row3]);
}

export function buildNowPlayingContainer(player, guildConfig = null, { includeControls = false, disabled = false, notice = null } = {}) {
  const track = player?.queue?.current ?? null;
  const paused = Boolean(player?.paused);
  const repeatMode = player?.repeatMode || 'off';
  const activeFilterId = getActiveFilter(player);
  const filterPreset = getFilterPreset(activeFilterId);
  const autoplay = Boolean(player?.getData?.('autoplay') ?? guildConfig?.autoplay);
  const stay247 = Boolean(guildConfig?.stay247?.enabled ?? player?.getData?.('stay247') ?? player?.stay247);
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

  const accentColor = !track ? (notice ? 'danger' : 'muted') : paused ? 'warning' : 'music';
  const body = [];

  if (!track) {
    if (notice) {
      body.push(
        textDisplay(`### Music Player · Playback Error\n${truncateText(notice, 600)}`),
      );
    } else {
      body.push(
        textDisplay('### Music Player · Idle\nNo track is currently playing. Use `/play` to add music.'),
      );
    }
  } else {
    const info = track.info || {};
    const safeTitle = truncateText(info.title || 'Unknown Track', 180);
    const safeAuthor = truncateText(info.author || 'Unknown Artist', 100);
    const titleLine = isValidLinkUrl(info.uri)
      ? `**[${safeTitle}](${info.uri})**`
      : `**${safeTitle}**`;
    const progress = buildProgressBar(player.position, info.duration, info.isStream);
    const requester = truncateText(formatRequester(track.requester), 120);
    const heading = paused ? '### Now Playing · Paused' : '### Now Playing';
    const metaLine = `Requested by ${requester} · Up Next: **${queueLength}** track${queueLength === 1 ? '' : 's'}`;

    if (isValidHttpsUrl(info.artworkUrl)) {
      body.push(
        section(
          [
            `${heading}\n${titleLine}\nby ${safeAuthor}`,
            progress,
            metaLine,
          ],
          thumbnail(info.artworkUrl, safeTitle),
        ),
      );
    } else {
      body.push(
        textDisplay(`${heading}\n${titleLine}\nby ${safeAuthor}\n\n${progress}\n${metaLine}`),
      );
    }
  }

  body.push(separator());
  body.push(textDisplay(`-# ${badges.join(' · ')}`, 300));

  if (includeControls) {
    body.push(separator());
    body.push(...buildControlPanelButtons(player, { disabled, autoplay }));
  }

  return createContainer({ accentColor, components: body });
}

export function buildNowPlayingPayload(player, guildConfig = null, { ephemeral = false, edit = false } = {}) {
  const container = buildNowPlayingContainer(player, guildConfig, { includeControls: false });
  return buildV2Payload(container, { ephemeral, edit });
}

export function buildControlPanelPayload(player, guildConfig = null, { disabled = false, edit = false, notice = null } = {}) {
  const container = buildNowPlayingContainer(player, guildConfig, { includeControls: true, disabled, notice });
  return buildV2Payload(container, { edit });
}

function hasComponentsV2Flag(message) {
  if (!message || typeof message !== 'object') return false;
  if (typeof message.flags?.has === 'function') {
    return message.flags.has(MessageFlags.IsComponentsV2);
  }
  if (typeof message.flags === 'number') {
    return (message.flags & MessageFlags.IsComponentsV2) !== 0;
  }
  if (typeof message.flags?.bitfield === 'number' || typeof message.flags?.bitfield === 'bigint') {
    return (BigInt(message.flags.bitfield) & BigInt(MessageFlags.IsComponentsV2)) !== 0n;
  }
  return false;
}

function panelEdit(message, player, guildConfig, disabled = false, { notice = null } = {}) {
  const payload = buildControlPanelPayload(player, guildConfig, { disabled, edit: true, notice });
  if (!hasComponentsV2Flag(message) && (message.content || message.embeds?.length)) {
    return { ...payload, content: null, embeds: [] };
  }
  return payload;
}

/**
 * Fetch the true newest message in a channel via `channel.messages.fetch({ limit: 1 })`,
 * falling back safely to `channel.lastMessageId` if `messages.fetch` is unavailable in
 * mocks or fails (e.g. missing ReadMessageHistory permissions).
 */
export async function fetchLatestMessage(channel) {
  if (!channel) return { id: null, message: null };

  const fallbackId = channel.lastMessageId ?? null;
  if (typeof channel.messages?.fetch === 'function') {
    try {
      const fetched = await channel.messages.fetch({ limit: 1 });
      if (fetched) {
        let latest = null;
        if (typeof fetched.first === 'function') {
          latest = fetched.first() ?? null;
        } else if (fetched instanceof Map) {
          latest = fetched.values().next().value ?? null;
        } else if (Array.isArray(fetched)) {
          latest = fetched[0] ?? null;
        } else if (typeof fetched === 'object' && typeof fetched.id === 'string') {
          latest = fetched;
        }
        if (latest?.id) {
          return { id: latest.id, message: latest };
        }
        if (typeof fetched.first === 'function' || fetched instanceof Map || Array.isArray(fetched)) {
          return { id: null, message: null };
        }
      }
    } catch {
      // Fall back to channel.lastMessageId when fetch({ limit: 1 }) is unavailable or denied.
    }
  }

  return { id: fallbackId, message: null };
}

export function isBotMusicPanelMessage(message, botUserId) {
  if (!message || !botUserId || typeof message.edit !== 'function') return false;
  if (message.author?.id !== botUserId) return false;
  if (!hasComponentsV2Flag(message)) return false;

  const buttons = extractV2InteractiveComponents(message);
  if (!buttons.length) return false;

  const ids = new Set(
    buttons
      .map((btn) => btn?.custom_id ?? btn?.customId)
      .filter((id) => typeof id === 'string'),
  );
  return ids.has(MUSIC_BUTTON_IDS.TOGGLE) || ids.has(MUSIC_BUTTON_IDS.STOP);
}

function makeIdleSnapshot(player) {
  if (!player) return null;
  return {
    queue: { current: null, tracks: [] },
    volume: player.volume,
    repeatMode: player.repeatMode,
    stay247: player.stay247,
    getData: typeof player.getData === 'function' ? (key) => player.getData(key) : undefined,
  };
}

function isMissingResourceError(error) {
  const code = Number(error?.code);
  return code === 10008 || code === 10003;
}

function isIgnorableDeleteError(error) {
  const code = Number(error?.code);
  return code === 10008 || code === 10003 || code === 50001 || code === 50013;
}

export class ControlPanelTracker {
  constructor() {
    this.panels = new Map();
    this.pending = new Map();
    this.generation = new Map();
    this.lockKeys = new Map();
    this.inFlight = new Set();
    this.lastUpdatedAt = new Map();
    this.lastGuildConfig = new Map();
    this.tickStoppers = new Map();
  }

  getLockKey(guildId) {
    let key = this.lockKeys.get(guildId);
    if (!key) {
      key = Symbol(`music_panel:${guildId}`);
      this.lockKeys.set(guildId, key);
    }
    return key;
  }

  bumpGeneration(guildId) {
    this.generation.set(guildId, (this.generation.get(guildId) ?? 0) + 1);
  }

  get(guildId) {
    return this.panels.get(guildId) ?? null;
  }

  set(guildId, channelId, messageId) {
    this.panels.set(guildId, { channelId, messageId });
  }

  delete(guildId) {
    this.stopAutoTick(guildId);
    this.bumpGeneration(guildId);
    this.pending.delete(guildId);
    this.panels.delete(guildId);
    this.lastUpdatedAt.delete(guildId);
    this.lastGuildConfig.delete(guildId);
  }

  hasAutoTick(guildId) {
    return this.tickStoppers.has(guildId);
  }

  stopAutoTick(guildId) {
    const stop = this.tickStoppers.get(guildId);
    if (stop) {
      this.tickStoppers.delete(guildId);
      try {
        stop();
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  stopAllAutoTicks() {
    for (const stop of this.tickStoppers.values()) {
      try {
        stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.tickStoppers.clear();
  }

  startAutoTick(client, player, guildConfig = null, { intervalMs = PANEL_TICK_INTERVAL_MS } = {}) {
    const guildId = player?.guildId;
    if (!guildId) return false;
    this.stopAutoTick(guildId);
    if (guildConfig) this.lastGuildConfig.set(guildId, guildConfig);

    const existing = this.panels.get(guildId);
    const track = player.queue?.current;
    if (!existing || existing.idle || !track || player.paused || track.info?.isStream) {
      return false;
    }

    const tick = () => this.runAutoTick(client, player);
    let stop = null;
    if (client && typeof client === 'object') {
      stop = scheduleInterval(client, tick, intervalMs);
    }
    if (!stop) {
      if (client?.stopping) return false;
      const timer = setInterval(() => {
        void tick();
      }, intervalMs);
      timer.unref?.();
      stop = () => clearInterval(timer);
    }

    this.tickStoppers.set(guildId, stop);
    return true;
  }

  async runAutoTick(client, player) {
    const guildId = player?.guildId;
    const existing = guildId ? this.panels.get(guildId) : null;
    if (!guildId || !existing || existing.idle) {
      if (guildId) this.stopAutoTick(guildId);
      return false;
    }

    const track = player.queue?.current;
    if (!track || player.paused || track.info?.isStream) {
      this.stopAutoTick(guildId);
      return false;
    }

    if (this.inFlight.has(guildId)) {
      return false;
    }

    const lastUpdate = this.lastUpdatedAt.get(guildId) ?? 0;
    if (lastUpdate > 0 && Date.now() - lastUpdate < PANEL_TICK_MIN_GAP_MS) {
      return false;
    }

    const effectiveConfig = this.lastGuildConfig.get(guildId) ?? null;
    return this.refresh(client, player, effectiveConfig, { allowFallbackSend: false });
  }

  async resolveChannel(client, channelId, { throwOnMissing = false } = {}) {
    if (!client?.channels || !channelId) return null;
    const cached = client.channels.cache?.get?.(channelId);
    if (cached) return cached;
    if (typeof client.channels.fetch === 'function') {
      try {
        return await client.channels.fetch(channelId);
      } catch (error) {
        if (throwOnMissing && isMissingResourceError(error)) throw error;
        return null;
      }
    }
    return null;
  }

  async retirePanel(client, guildId, { disableOnly = false, player = null, guildConfig = null, notice = null } = {}) {
    this.stopAutoTick(guildId);
    this.bumpGeneration(guildId);
    this.pending.delete(guildId);
    this.lastUpdatedAt.delete(guildId);
    const savedConfig = guildConfig ?? this.lastGuildConfig.get(guildId) ?? null;
    this.lastGuildConfig.delete(guildId);

    const existing = this.panels.get(guildId);
    if (!existing) return;

    let target = existing;
    if (disableOnly) {
      // Keep tracking the retired Idle panel so subsequent /play, /search, /nowplaying,
      // or trackStart can edit it in place (if still newest) or delete it (if chat moved on).
      target = {
        channelId: existing.channelId,
        messageId: existing.messageId,
        message: existing.message ?? null,
        idle: true,
      };
      this.panels.set(guildId, target);
    } else {
      this.panels.delete(guildId);
    }

    // A refresh that already sent its edit must finish before the final disable.
    return Mutex.runExclusive(this.getLockKey(guildId), async () => {
      this.inFlight.add(guildId);
      try {
        return await this.retireMessage(client, guildId, target, {
          disableOnly,
          player,
          guildConfig: savedConfig,
          notice,
        });
      } finally {
        this.inFlight.delete(guildId);
      }
    });
  }

  async retireMessage(client, guildId, existing, { disableOnly = false, player = null, guildConfig = null, notice = null } = {}) {
    this.stopAutoTick(guildId);
    if (!existing) return;

    try {
      let channel;
      try {
        channel = await this.resolveChannel(client, existing.channelId, { throwOnMissing: true });
      } catch (error) {
        if (isMissingResourceError(error) && this.panels.get(guildId) === existing) {
          this.panels.delete(guildId);
        }
        return;
      }
      if (!channel) return;

      let message = null;
      if (typeof channel.messages?.fetch === 'function') {
        message = await channel.messages.fetch(existing.messageId).catch((error) => {
          if (isMissingResourceError(error) && this.panels.get(guildId) === existing) {
            this.panels.delete(guildId);
          }
          return null;
        });
      } else {
        message = existing.message ?? null;
      }
      if (!message) return;

      const idlePlayer = makeIdleSnapshot(player);
      const disabledPayload = panelEdit(message, idlePlayer, guildConfig, true, { notice });
      if (disableOnly) {
        try {
          await message.edit(disabledPayload);
          if (this.panels.get(guildId) === existing) {
            this.panels.set(guildId, {
              channelId: existing.channelId,
              messageId: message.id || existing.messageId,
              message,
              idle: true,
            });
          }
        } catch (error) {
          if (isMissingResourceError(error) && this.panels.get(guildId) === existing) {
            this.panels.delete(guildId);
          }
        }
      } else {
        await message.delete().catch(async (error) => {
          if (isIgnorableDeleteError(error)) return;
          await message.edit?.(disabledPayload).catch(() => {});
        });
        if (this.panels.get(guildId) === existing) {
          this.panels.delete(guildId);
        }
      }
    } catch (error) {
      logger.debug(`Could not retire music control panel for guild ${guildId}: ${error?.message}`);
    }
  }

  async deleteTrackedMessage(client, guildId, existing, { player = null, guildConfig = null } = {}) {
    try {
      const channel = await this.resolveChannel(client, existing.channelId);
      const message = typeof channel?.messages?.fetch === 'function'
        ? await channel.messages.fetch(existing.messageId).catch(() => null)
        : (existing.message ?? null);
      if (!message) return;

      await message.delete().catch(async (error) => {
        if (isIgnorableDeleteError(error)) return;
        const idlePlayer = makeIdleSnapshot(player);
        await message.edit?.(panelEdit(message, idlePlayer, guildConfig, true)).catch(() => {});
      });
    } catch (error) {
      logger.debug(`Could not delete previous music control panel for guild ${guildId}: ${error?.message}`);
    }
  }

  async sendOrReplace(client, player, guildConfig = null, { channelId = null } = {}) {
    if (!player?.guildId) return null;
    const { guildId } = player;
    const targetChannelId = channelId || player.textChannelId;
    if (!targetChannelId) return null;

    if (guildConfig) this.lastGuildConfig.set(guildId, guildConfig);
    const startGen = this.generation.get(guildId) ?? 0;

    return Mutex.runExclusive(this.getLockKey(guildId), async () => {
      if ((this.generation.get(guildId) ?? 0) !== startGen) return null;
      const effectiveConfig = guildConfig ?? this.lastGuildConfig.get(guildId) ?? null;
      const token = Symbol();
      this.pending.set(guildId, token);
      this.inFlight.add(guildId);

      try {
        const existing = this.panels.get(guildId);
        const channel = await this.resolveChannel(client, targetChannelId);
        if (!channel || this.pending.get(guildId) !== token || (this.generation.get(guildId) ?? 0) !== startGen) {
          return null;
        }

        const needsLatestCheck = !existing || existing.channelId === targetChannelId;
        const latest = needsLatestCheck ? await fetchLatestMessage(channel) : { id: null, message: null };
        if (this.pending.get(guildId) !== token || (this.generation.get(guildId) ?? 0) !== startGen) {
          return null;
        }

        let deletedOrMissing = false;

        // Sticky single-panel rule 1: if tracked panel (active OR retired Idle) is in the SAME channel
        // AND is still the newest message, edit it in place (zero delete flicker, 1 message total).
        if (
          existing
          && existing.channelId === targetChannelId
          && latest.id
          && latest.id === existing.messageId
        ) {
          let existingMessage = latest.message?.edit ? latest.message : null;
          if (!existingMessage && typeof channel.messages?.fetch === 'function') {
            existingMessage = await channel.messages.fetch(existing.messageId).catch((error) => {
              if (isMissingResourceError(error)) {
                if (this.panels.get(guildId) === existing) this.panels.delete(guildId);
                deletedOrMissing = true;
              }
              return null;
            });
          } else if (!existingMessage && existing.message?.edit) {
            existingMessage = existing.message;
          }
          if (this.pending.get(guildId) !== token || (this.generation.get(guildId) ?? 0) !== startGen) {
            return null;
          }
          if (existingMessage?.edit) {
            try {
              await existingMessage.edit(panelEdit(existingMessage, player, effectiveConfig));
              this.set(guildId, targetChannelId, existingMessage.id || existing.messageId);
              this.lastUpdatedAt.set(guildId, Date.now());
              return existingMessage;
            } catch (error) {
              if (isMissingResourceError(error)) {
                if (this.panels.get(guildId) === existing) this.panels.delete(guildId);
                deletedOrMissing = true;
              }
              logger.debug(`Sticky in-place edit failed in guild ${guildId}; reposting: ${error?.message}`);
            }
          }
        }

        // Post-restart adoption: if tracker has no entry for this guild, inspect the single fetched
        // latest message — if it is our bot's Components V2 music panel, adopt and edit it in place.
        if (!existing && latest.message && isBotMusicPanelMessage(latest.message, client?.user?.id)) {
          try {
            await latest.message.edit(panelEdit(latest.message, player, effectiveConfig));
            this.set(guildId, targetChannelId, latest.message.id);
            this.lastUpdatedAt.set(guildId, Date.now());
            return latest.message;
          } catch (error) {
            logger.debug(`Post-restart panel adoption edit failed in guild ${guildId}; posting fresh panel: ${error?.message}`);
          }
        }

        // Sticky single-panel rule 2: another message appeared after the panel (even while Idle),
        // channel changed, or no panel yet -> delete the old tracked panel cleanly and send a fresh
        // Now Playing card at the bottom.
        if (existing) {
          if (this.panels.get(guildId) === existing) this.panels.delete(guildId);
          if (!deletedOrMissing) {
            await this.deleteTrackedMessage(client, guildId, existing, { player, guildConfig: effectiveConfig });
            if (this.pending.get(guildId) !== token || (this.generation.get(guildId) ?? 0) !== startGen) {
              return null;
            }
          }
        }

        if (!channel.send) return null;
        const payload = buildControlPanelPayload(player, effectiveConfig);
        const message = await channel.send(payload).catch((error) => {
          logger.debug(`Failed to send music control panel in guild ${guildId}: ${error?.message}`);
          return null;
        });
        if (this.pending.get(guildId) !== token || (this.generation.get(guildId) ?? 0) !== startGen) {
          const disabledPayload = buildControlPanelPayload(null, null, { disabled: true, edit: true });
          await message?.delete?.().catch(() => message.edit?.(disabledPayload).catch(() => {}));
          return null;
        }
        if (message?.id) {
          this.set(guildId, targetChannelId, message.id);
          this.lastUpdatedAt.set(guildId, Date.now());
        }
        return message;
      } finally {
        this.inFlight.delete(guildId);
        if (this.pending.get(guildId) === token) this.pending.delete(guildId);
      }
    });
  }

  async refresh(client, player, guildConfig = null, { allowFallbackSend = true } = {}) {
    if (!player?.guildId) return false;
    const { guildId } = player;
    const existing = this.panels.get(guildId);
    if (!existing) return false;
    if (guildConfig) this.lastGuildConfig.set(guildId, guildConfig);
    const effectiveConfig = guildConfig ?? this.lastGuildConfig.get(guildId) ?? null;

    return Mutex.runExclusive(this.getLockKey(guildId), async () => {
      this.inFlight.add(guildId);
      try {
        return await this.refreshMessage(client, player, effectiveConfig, existing, { allowFallbackSend });
      } finally {
        this.inFlight.delete(guildId);
      }
    });
  }

  async refreshMessage(client, player, guildConfig, existing, { allowFallbackSend = true } = {}) {
    const { guildId } = player;
    if (this.panels.get(guildId) !== existing) return false;

    let channel;
    try {
      channel = await this.resolveChannel(client, existing.channelId, { throwOnMissing: true });
    } catch (error) {
      if (isMissingResourceError(error) && this.panels.get(guildId) === existing) {
        this.panels.delete(guildId);
        this.stopAutoTick(guildId);
      }
      return false;
    }

    const message = await channel?.messages?.fetch?.(existing.messageId).catch((error) => {
      if (isMissingResourceError(error) && this.panels.get(guildId) === existing) {
        this.panels.delete(guildId);
        this.stopAutoTick(guildId);
      }
      return null;
    });
    if (this.panels.get(guildId) !== existing || !message?.edit) return false;

    const editPayload = panelEdit(message, player, guildConfig, Boolean(existing.idle));
    try {
      await message.edit(editPayload);
      this.lastUpdatedAt.set(guildId, Date.now());
      return true;
    } catch (error) {
      if (isMissingResourceError(error)) {
        if (this.panels.get(guildId) === existing) this.panels.delete(guildId);
        this.stopAutoTick(guildId);
        return false;
      }
      // Editing a legacy pre-V2 message with Components V2 flags fails on Discord:
      // fall back cleanly by sending a new V2 panel message without crashing (never during auto-tick).
      if (allowFallbackSend && !hasComponentsV2Flag(message) && isLegacyV2EditError(error)
          && channel?.send && this.panels.get(guildId) === existing) {
        logger.debug(`Legacy music panel edit failed in guild ${guildId}; replacing with V2 panel: ${error?.message}`);
        await message.delete?.().catch(() => {});
        if (this.panels.get(guildId) !== existing) return false;
        const fresh = await channel.send(buildControlPanelPayload(player, guildConfig)).catch((sendErr) => {
          logger.debug(`Fallback V2 panel send failed in guild ${guildId}: ${sendErr?.message}`);
          return null;
        });
        if (this.panels.get(guildId) !== existing) {
          await fresh?.delete?.().catch(() => fresh.edit(panelEdit(fresh, null, null, true)).catch(() => {}));
          return false;
        }
        if (fresh?.id) {
          this.set(guildId, existing.channelId, fresh.id);
          this.lastUpdatedAt.set(guildId, Date.now());
          return true;
        }
        this.panels.delete(guildId);
        return false;
      }
      logger.debug(`Failed to refresh music control panel in guild ${guildId}: ${error?.message}`);
      return false;
    }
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

export function buildQueuePayload(player, requestedPage = 1, pageSize = 10, { ephemeral = false, edit = false } = {}) {
  const current = player?.queue?.current ?? null;
  const tracks = Array.isArray(player?.queue?.tracks) ? player.queue.tracks : [];
  pageSize = Math.max(1, Math.min(10, Math.floor(Number(pageSize) || 10)));
  const totalPages = Math.min(100, Math.max(1, Math.ceil(tracks.length / pageSize)));
  const page = Math.min(totalPages, Math.max(1, Math.floor(Number(requestedPage) || 1)));
  const start = (page - 1) * pageSize;
  const slice = tracks.slice(start, start + pageSize);

  const totalQueueMs = tracks.reduce((sum, track) => sum + (Number(track?.info?.duration) || 0), 0);
  const currentTitle = current ? truncateText(current.info?.title || 'Unknown', 120) : null;
  const currentLine = current
    ? `**Now Playing:** ${currentTitle} \`[${current.info?.isStream ? 'LIVE' : formatTrackDuration(current.info?.duration)}]\``
    : '**Now Playing:** Nothing';

  const queueLines = slice.length
    ? slice.map((track, idx) => {
        const position = start + idx + 1;
        const title = truncateText(track?.info?.title || 'Unknown', 90);
        const dur = track?.info?.isStream ? 'LIVE' : formatTrackDuration(track?.info?.duration);
        return `\`${position}.\` ${title} \`[${dur}]\``;
      })
    : ['*The queue is currently empty.*'];

  const footerText = `-# Tracks Queued: ${tracks.length} · Queue Duration: ${formatTrackDuration(totalQueueMs)} · ${formatRepeatLabel(player?.repeatMode || 'off')} · Page ${page} of ${totalPages}`;

  const container = createContainer({
    accentColor: 'music',
    components: [
      textDisplay(`### Music Queue\n${currentLine}`, 400),
      separator(),
      textDisplay(queueLines.join('\n'), 3000),
      separator(),
      textDisplay(footerText, 300),
      totalPages > 1 && new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('Prev').setStyle(ButtonStyle.Secondary)
          .setCustomId(`music_queue_page:${Math.max(1, page - 1)}`).setDisabled(page === 1),
        new ButtonBuilder().setLabel('Next').setStyle(ButtonStyle.Secondary)
          .setCustomId(`music_queue_page:${Math.min(totalPages, page + 1)}`).setDisabled(page === totalPages),
      ),
    ],
  });

  return {
    ...buildV2Payload(container, { ephemeral, edit, allowedMentions: { parse: [] } }),
    page,
    totalPages,
  };
}
