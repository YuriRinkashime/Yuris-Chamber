import { LavalinkManager } from 'lavalink-client';
import { z } from 'zod';
import { logger } from '../utils/logger.js';
import {
  ControlPanelTracker,
  clearVoiceChannelStatus,
  updateVoiceChannelStatus,
} from './controlPanel.js';
import {
  disableStay247,
  getAllStay247Guilds,
  getGuildMusicConfig,
} from './musicState.js';

export const IDLE_DISCONNECT_MS = 3 * 60 * 1000;
export const BASE_RECONNECT_DELAY_MS = 5_000;
export const MAX_RECONNECT_DELAY_MS = 60_000;

const URL_REGEX = /^https?:\/\//i;
const EXPLICIT_SOURCE_PREFIX_REGEX = /^[a-z0-9]+search:/i;
const YOUTUBE_PREFIX_REGEX = /^ytm?search:/i;

const RawNodeSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  host: z.string().trim().min(1),
  port: z.coerce.number().int().min(1).max(65535).default(2333),
  authorization: z.string().trim().min(1),
  secure: z.union([z.boolean(), z.string()]).optional().transform((val) => {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') return val.trim().toLowerCase() === 'true' || val.trim() === '1';
    return false;
  }),
  regions: z.array(z.string()).optional(),
  retryAmount: z.coerce.number().int().min(0).max(50).optional(),
  retryDelay: z.coerce.number().int().min(500).max(60_000).optional(),
});

function normalizeNodeEntry(raw, index) {
  const parsed = RawNodeSchema.parse(raw);
  return {
    id: parsed.id || `node-${index + 1}`,
    host: parsed.host,
    port: parsed.port,
    authorization: parsed.authorization,
    secure: Boolean(parsed.secure),
    ...(parsed.regions ? { regions: parsed.regions } : {}),
    retryAmount: parsed.retryAmount ?? 5,
    retryDelay: parsed.retryDelay ?? BASE_RECONNECT_DELAY_MS,
    enablePingOnStatsCheck: true,
    heartBeatInterval: 30_000,
    requestSignalTimeoutMS: 10_000,
  };
}

/**
 * Parse Lavalink node configuration from LAVALINK_NODES JSON array or
 * single-node LAVALINK_HOST/PORT/PASSWORD/SECURE fallback env vars.
 */
export function parseLavalinkNodes(env = process.env) {
  const rawJson = env?.LAVALINK_NODES?.trim();
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (error) {
      throw new Error(`Invalid LAVALINK_NODES JSON: ${error.message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error('LAVALINK_NODES must be a JSON array of node objects.');
    }
    if (parsed.length === 0) return [];

    const seenIds = new Set();
    return parsed.map((entry, idx) => {
      const node = normalizeNodeEntry(entry, idx);
      if (seenIds.has(node.id)) {
        throw new Error(`Duplicate Lavalink node id: ${node.id}`);
      }
      seenIds.add(node.id);
      return node;
    });
  }

  const host = env?.LAVALINK_HOST?.trim();
  if (!host) return [];

  const authorization = (env?.LAVALINK_PASSWORD ?? env?.LAVALINK_AUTHORIZATION ?? '').trim();
  if (!authorization) {
    throw new Error('LAVALINK_PASSWORD is required when LAVALINK_HOST is set.');
  }

  return [
    normalizeNodeEntry(
      {
        id: env?.LAVALINK_ID?.trim() || 'main',
        host,
        port: env?.LAVALINK_PORT || 2333,
        authorization,
        secure: env?.LAVALINK_SECURE || false,
      },
      0,
    ),
  ];
}

export function checkDaveReadiness(infoOrVersion) {
  let major = null;
  let minor = null;
  let patch = 0;
  let versionString = 'unknown';

  if (typeof infoOrVersion === 'string' && infoOrVersion.trim()) {
    versionString = infoOrVersion.trim();
    const match = versionString.match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
    if (match) {
      major = Number(match[1]);
      minor = Number(match[2]);
      patch = Number(match[3] || 0);
    }
  } else if (infoOrVersion && typeof infoOrVersion === 'object') {
    const v = infoOrVersion.version ?? infoOrVersion;
    if (typeof v?.major === 'number' && typeof v?.minor === 'number') {
      major = v.major;
      minor = v.minor;
      patch = typeof v.patch === 'number' ? v.patch : 0;
      versionString = v.semver || `${major}.${minor}.${patch}`;
    } else if (typeof v?.semver === 'string') {
      return checkDaveReadiness(v.semver);
    }
  }

  if (major === null || minor === null) {
    return {
      version: versionString,
      daveReady: false,
      warning: 'Version unknown (node offline or info unavailable)',
    };
  }

  const daveReady = major > 4 || (major === 4 && minor >= 2);
  return {
    version: versionString,
    daveReady,
    warning: daveReady
      ? null
      : `Lavalink ${versionString} is below v4.2.0 and lacks DAVE E2EE voice support`,
  };
}

function isSearchFailure(result) {
  if (!result) return true;
  if (result.loadType === 'error' || result.loadType === 'empty') return true;
  if (!Array.isArray(result.tracks) || result.tracks.length === 0) return true;
  return false;
}

function transformRequester(requester) {
  if (!requester) return null;
  if (typeof requester === 'string') return { id: requester };
  return {
    id: requester.id ? String(requester.id) : null,
    username: requester.username ?? requester.user?.username ?? null,
    tag: requester.tag ?? requester.user?.tag ?? null,
  };
}

export class MusicManager {
  constructor(client, {
    nodes = null,
    lavalinkFactory = null,
    idleTimeoutMs = IDLE_DISCONNECT_MS,
    reconnectBaseDelayMs = BASE_RECONNECT_DELAY_MS,
  } = {}) {
    this.client = client;
    this.nodeConfigs = nodes ?? parseLavalinkNodes(process.env);
    this.lavalinkFactory = lavalinkFactory;
    this.idleTimeoutMs = idleTimeoutMs;
    this.reconnectBaseDelayMs = reconnectBaseDelayMs;

    this.lavalink = null;
    this.panels = new ControlPanelTracker();
    this.idleTimers = new Map();
    this.reconnectTimers = new Map();
    this.reconnectAttempts = new Map();
    this.restoring247 = false;
    this.shuttingDown = false;
  }

  get configured() {
    return this.nodeConfigs.length > 0;
  }

  get useable() {
    return Boolean(this.lavalink?.useable);
  }

  createLavalinkInstance(clientData) {
    const options = {
      nodes: this.nodeConfigs.map((node) => ({ ...node })),
      sendToShard: (guildId, payload) => {
        this.client.guilds?.cache?.get?.(guildId)?.shard?.send?.(payload);
      },
      client: clientData,
      autoSkip: true,
      autoMove: true,
      catchLifeCycleRejections: true,
      playerOptions: {
        defaultSearchPlatform: 'ytsearch',
        clientBasedPositionUpdateInterval: 500,
        requesterTransformer: transformRequester,
        onDisconnect: {
          autoReconnect: true,
          destroyPlayer: false,
        },
        onEmptyQueue: {
          autoPlayFunction: (player, lastTrack) => this.handleAutoplay(player, lastTrack),
        },
      },
      queueOptions: {
        maxPreviousTracks: 25,
      },
    };

    if (typeof this.lavalinkFactory === 'function') {
      return this.lavalinkFactory(options);
    }
    return new LavalinkManager(options);
  }

  async init() {
    if (!this.configured) return false;
    if (this.lavalink?.initiated) return true;

    const clientData = {
      id: this.client.user?.id || this.client.config?.bot?.clientId || '',
      username: this.client.user?.username || 'YurisChamber',
    };

    this.lavalink = this.createLavalinkInstance(clientData);
    this.attachListeners();
    await this.lavalink.init(clientData);
    logger.info(`MusicManager initialized with ${this.nodeConfigs.length} Lavalink node(s)`);
    return true;
  }

  sendRawData(packet) {
    if (!this.lavalink?.initiated) return;
    try {
      const maybePromise = this.lavalink.sendRawData(packet);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch((error) => {
          logger.debug(`Lavalink sendRawData error: ${error?.message}`);
        });
      }
    } catch (error) {
      logger.debug(`Lavalink sendRawData threw: ${error?.message}`);
    }
  }

  attachListeners() {
    const nm = this.lavalink?.nodeManager;
    if (nm?.on) {
      nm.on('connect', (node) => {
        const nodeId = node?.id || node?.options?.id;
        this.clearReconnectTimer(nodeId);
        this.reconnectAttempts.delete(nodeId);
        logger.info(`Lavalink node connected: ${nodeId}`);

        if (!node.info && typeof node.fetchInfo === 'function') {
          node.fetchInfo().then((info) => {
            if (info) node.info = info;
            const dave = checkDaveReadiness(node.info);
            if (!dave.daveReady && dave.warning) {
              logger.warn(`Lavalink node ${nodeId}: ${dave.warning}`);
            }
          }).catch(() => {});
        } else if (node.info) {
          const dave = checkDaveReadiness(node.info);
          if (!dave.daveReady && dave.warning) {
            logger.warn(`Lavalink node ${nodeId}: ${dave.warning}`);
          }
        }

        this.restore247Guilds().catch((error) => {
          logger.error('Failed to restore 24/7 voice guilds on node connect:', error);
        });
      });

      nm.on('disconnect', (node, reason) => {
        const nodeId = node?.id || node?.options?.id;
        logger.warn(`Lavalink node disconnected: ${nodeId} (${reason?.code ?? 'no-code'} ${reason?.reason ?? ''})`);
        if (this.shuttingDown) return;

        this.migrateNodePlayers(nodeId).catch((error) => {
          logger.error(`Player migration failed after node ${nodeId} disconnect:`, error);
        });
        this.scheduleNodeReconnect(node);
      });

      nm.on('error', (node, error) => {
        const nodeId = node?.id || node?.options?.id;
        logger.error(`Lavalink node error (${nodeId}): ${error?.message || error}`);
        if (!this.shuttingDown && node && !node.connected) {
          this.scheduleNodeReconnect(node);
        }
      });

      nm.on('reconnecting', (node) => {
        logger.info(`Lavalink node reconnecting: ${node?.id || node?.options?.id}`);
      });
    }

    if (this.lavalink?.on) {
      this.lavalink.on('trackStart', async (player, track) => {
        this.clearIdleTimer(player.guildId);
        const guildConfig = await this.safeGetGuildConfig(player.guildId);
        if (guildConfig) {
          player.setData?.('autoplay', Boolean(guildConfig.autoplay));
        }

        await this.panels.sendOrReplace(this.client, player, guildConfig);

        if (guildConfig?.vcStatusEnabled !== false && player.voiceChannelId && track?.info?.title) {
          const status = `Playing: ${track.info.title}${track.info.author ? ` - ${track.info.author}` : ''}`;
          await updateVoiceChannelStatus(this.client, player.voiceChannelId, status);
        }
      });

      this.lavalink.on('trackError', (player, track, payload) => {
        logger.warn(`Track error in guild ${player?.guildId} (${track?.info?.title || 'unknown'}): ${payload?.exception?.message || payload?.error || 'unknown'}`);
      });

      this.lavalink.on('trackStuck', (player, track, payload) => {
        logger.warn(`Track stuck in guild ${player?.guildId} (${track?.info?.title || 'unknown'}) threshold=${payload?.thresholdMs}ms`);
      });

      this.lavalink.on('queueEnd', async (player) => {
        if (player.voiceChannelId) {
          await clearVoiceChannelStatus(this.client, player.voiceChannelId);
        }
        await this.panels.retirePanel(this.client, player.guildId, { disableOnly: true });

        const guildConfig = await this.safeGetGuildConfig(player.guildId);
        if (!guildConfig?.stay247?.enabled) {
          this.scheduleIdleDisconnect(player.guildId);
        }
      });

      this.lavalink.on('playerDestroy', async (player) => {
        this.clearIdleTimer(player.guildId);
        await this.panels.retirePanel(this.client, player.guildId);
        if (player.voiceChannelId) {
          await clearVoiceChannelStatus(this.client, player.voiceChannelId);
        }
      });

      this.lavalink.on('playerVoiceLeave', async (player) => {
        const humans = this.countHumanListenersInPlayerChannel(player);
        if (humans !== null && humans === 0) {
          const guildConfig = await this.safeGetGuildConfig(player.guildId);
          if (!guildConfig?.stay247?.enabled) {
            this.scheduleIdleDisconnect(player.guildId);
          }
        }
      });

      this.lavalink.on('playerVoiceJoin', (player) => {
        const humans = this.countHumanListenersInPlayerChannel(player);
        if (humans !== null && humans > 0) {
          this.clearIdleTimer(player.guildId);
        }
      });
    }
  }

  async safeGetGuildConfig(guildId) {
    try {
      if (!this.client?.db) return null;
      return await getGuildMusicConfig(this.client.db, guildId);
    } catch (error) {
      logger.warn(`Failed to read music config for guild ${guildId}: ${error?.message}`);
      return null;
    }
  }

  countHumanListenersInPlayerChannel(player) {
    const guild = this.client.guilds?.cache?.get?.(player?.guildId);
    const channel = guild?.channels?.cache?.get?.(player?.voiceChannelId);
    const members = channel?.members;
    if (!members) return null;
    if (typeof members.filter === 'function') {
      return members.filter((m) => !m?.user?.bot).size;
    }
    return null;
  }

  scheduleIdleDisconnect(guildId) {
    this.clearIdleTimer(guildId);
    if (this.shuttingDown) return;

    const timer = setTimeout(async () => {
      this.idleTimers.delete(guildId);
      const player = this.getPlayer(guildId);
      if (!player) return;

      const guildConfig = await this.safeGetGuildConfig(guildId);
      if (guildConfig?.stay247?.enabled) return;

      const humans = this.countHumanListenersInPlayerChannel(player);
      const stillPlayingWithListeners = Boolean(player.playing && (humans === null || humans > 0));
      if (stillPlayingWithListeners) return;

      logger.info(`Idle timeout reached in guild ${guildId}, disconnecting player.`);
      await player.destroy('IdleTimeout').catch(() => {});
    }, this.idleTimeoutMs);

    timer.unref?.();
    this.idleTimers.set(guildId, timer);
  }

  clearIdleTimer(guildId) {
    const existing = this.idleTimers.get(guildId);
    if (existing) {
      clearTimeout(existing);
      this.idleTimers.delete(guildId);
    }
  }

  clearReconnectTimer(nodeId) {
    const existing = this.reconnectTimers.get(nodeId);
    if (existing) {
      clearTimeout(existing);
      this.reconnectTimers.delete(nodeId);
    }
  }

  scheduleNodeReconnect(node) {
    const nodeId = node?.id || node?.options?.id;
    if (!nodeId || this.shuttingDown || this.reconnectTimers.has(nodeId)) return;

    const attempt = (this.reconnectAttempts.get(nodeId) || 0) + 1;
    this.reconnectAttempts.set(nodeId, attempt);
    const delay = Math.min(this.reconnectBaseDelayMs * Math.pow(2, attempt - 1), MAX_RECONNECT_DELAY_MS);

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(nodeId);
      if (this.shuttingDown || node.connected) return;
      try {
        logger.info(`Attempting backoff reconnect for Lavalink node ${nodeId} (attempt ${attempt})`);
        node.connect?.();
      } catch (error) {
        logger.warn(`Reconnect attempt failed for node ${nodeId}: ${error?.message}`);
        this.scheduleNodeReconnect(node);
      }
    }, delay);

    timer.unref?.();
    this.reconnectTimers.set(nodeId, timer);
  }

  async migrateNodePlayers(failedNodeId) {
    if (!this.lavalink?.players || !this.lavalink?.nodeManager) return 0;

    const candidates = this.getHealthyNodes().filter((n) => (n.id || n.options?.id) !== failedNodeId);
    if (candidates.length === 0) return 0;

    const targetNode = candidates[0];
    const targetId = targetNode.id || targetNode.options?.id;
    let migrated = 0;

    for (const player of this.lavalink.players.values()) {
      const currentNodeId = player.node?.id || player.node?.options?.id;
      if (currentNodeId !== failedNodeId) continue;

      try {
        if (typeof player.changeNode === 'function') {
          await player.changeNode(targetNode, false);
          migrated += 1;
        } else if (typeof player.moveNode === 'function') {
          await player.moveNode(targetId);
          migrated += 1;
        }
      } catch (error) {
        logger.warn(`Failed to migrate player ${player.guildId} from ${failedNodeId} to ${targetId}: ${error?.message}`);
      }
    }

    if (migrated > 0) {
      logger.info(`Migrated ${migrated} player(s) from ${failedNodeId} to ${targetId}`);
    }
    return migrated;
  }

  getHealthyNodes() {
    const nm = this.lavalink?.nodeManager;
    if (!nm) return [];
    if (typeof nm.leastUsedNodes === 'function') {
      const sorted = nm.leastUsedNodes('players');
      if (Array.isArray(sorted) && sorted.length > 0) {
        return sorted.filter((n) => n?.connected);
      }
    }
    if (nm.nodes) {
      return [...nm.nodes.values()].filter((n) => n?.connected);
    }
    return [];
  }

  getPlayer(guildId) {
    return this.lavalink?.getPlayer?.(guildId) ?? this.lavalink?.players?.get?.(guildId) ?? null;
  }

  async getOrCreatePlayer({ guildId, voiceChannelId, textChannelId }) {
    if (!this.useable) {
      throw new Error('No Lavalink audio nodes are currently connected.');
    }

    let player = this.getPlayer(guildId);
    const guildConfig = await this.safeGetGuildConfig(guildId);

    if (!player) {
      player = this.lavalink.createPlayer({
        guildId,
        voiceChannelId,
        textChannelId,
        volume: guildConfig?.defaultVolume ?? 60,
        selfDeaf: true,
        selfMute: false,
        instaUpdateFiltersFix: true,
      });
      player.setData?.('autoplay', Boolean(guildConfig?.autoplay));
    } else if (textChannelId && player.textChannelId !== textChannelId) {
      player.textChannelId = textChannelId;
    }

    if (!player.connected) {
      await player.connect();
    }

    return player;
  }

  /**
   * Search or resolve tracks with automatic YouTube -> SoundCloud fallback.
   * Direct multi-source URLs (YouTube, Spotify, SoundCloud, Apple Music, Deezer)
   * are resolved natively by the Lavalink v4 node.
   */
  async searchWithFallback(player, rawQuery, requester) {
    const trimmed = String(rawQuery || '').trim();
    if (!trimmed) {
      return { loadType: 'empty', tracks: [], playlist: null, exception: null, fallbackUsed: null };
    }

    const isUrl = URL_REGEX.test(trimmed);
    const hasExplicitPrefix = EXPLICIT_SOURCE_PREFIX_REGEX.test(trimmed);
    const isExplicitYoutube = YOUTUBE_PREFIX_REGEX.test(trimmed);

    // Direct URLs (Spotify, Apple Music, Deezer, SoundCloud, YouTube, etc.)
    if (isUrl) {
      const result = await player.search({ query: trimmed }, requester);
      return { ...result, fallbackUsed: null };
    }

    // Explicit non-YouTube search prefixes (e.g. spsearch:, scsearch:, amsearch:, dzsearch:)
    if (hasExplicitPrefix && !isExplicitYoutube) {
      const result = await player.search({ query: trimmed }, requester);
      return { ...result, fallbackUsed: null };
    }

    // Default YouTube search (or explicit ytsearch:/ytmsearch:) with SoundCloud fallback
    const cleanQuery = isExplicitYoutube ? trimmed.replace(YOUTUBE_PREFIX_REGEX, '').trim() : trimmed;
    const primarySource = isExplicitYoutube
      ? trimmed.slice(0, trimmed.indexOf(':')).toLowerCase()
      : 'ytsearch';

    let primaryError = null;
    try {
      const primaryResult = await player.search({ query: cleanQuery, source: primarySource }, requester);
      if (!isSearchFailure(primaryResult)) {
        return { ...primaryResult, fallbackUsed: null };
      }
      primaryError = primaryResult?.exception?.message || primaryResult?.loadType || 'empty';
    } catch (error) {
      primaryError = error?.message || String(error);
    }

    logger.warn(`Primary search (${primarySource}) failed for "${cleanQuery}" (${primaryError}); retrying via scsearch`);

    try {
      const fallbackResult = await player.search({ query: cleanQuery, source: 'scsearch' }, requester);
      return { ...fallbackResult, fallbackUsed: 'scsearch' };
    } catch (fallbackError) {
      return {
        loadType: 'error',
        tracks: [],
        playlist: null,
        exception: {
          message: fallbackError?.message || primaryError || 'Search failed on all sources.',
          severity: 'COMMON',
        },
        fallbackUsed: 'scsearch',
      };
    }
  }

  async handleAutoplay(player, lastTrack) {
    try {
      const guildConfig = await this.safeGetGuildConfig(player.guildId);
      const autoplayEnabled = Boolean(player.getData?.('autoplay') ?? guildConfig?.autoplay);
      if (!autoplayEnabled || !lastTrack?.info) return;

      const recentIds = new Set(
        [
          lastTrack.info.identifier,
          ...(player.queue?.previous || []).slice(0, 15).map((t) => t?.info?.identifier),
        ].filter(Boolean),
      );

      const query = lastTrack.info.author && lastTrack.info.author !== 'Unknown'
        ? `${lastTrack.info.author} ${lastTrack.info.title}`
        : lastTrack.info.title;

      const result = await this.searchWithFallback(player, query, {
        id: this.client.user?.id || 'autoplay',
        username: 'Autoplay',
      });

      const candidate = (result.tracks || []).find(
        (t) => t?.info?.identifier && !recentIds.has(t.info.identifier),
      );
      if (candidate) {
        await player.queue.add(candidate);
      }
    } catch (error) {
      logger.debug(`Autoplay lookup failed in guild ${player?.guildId}: ${error?.message}`);
    }
  }

  async restore247Guilds() {
    if (this.restoring247 || this.shuttingDown || !this.useable || !this.client?.db) {
      return { restored: 0, disabled: 0 };
    }

    this.restoring247 = true;
    let restored = 0;
    let disabled = 0;

    try {
      const entries = await getAllStay247Guilds(this.client.db);
      for (const { guildId, stay247, config } of entries) {
        if (this.shuttingDown) break;
        const existing = this.getPlayer(guildId);
        if (existing?.connected) continue;

        const guild = this.client.guilds?.cache?.get?.(guildId);
        if (!guild) continue;

        let voiceChannel = guild.channels?.cache?.get?.(stay247.voiceChannelId) ?? null;
        if (!voiceChannel && typeof guild.channels?.fetch === 'function') {
          try {
            voiceChannel = await guild.channels.fetch(stay247.voiceChannelId);
          } catch (error) {
            if (error?.code === 10003) {
              logger.warn(`Auto-disabling 24/7 for guild ${guildId}: voice channel ${stay247.voiceChannelId} no longer exists (10003).`);
              await disableStay247(this.client.db, guildId);
              disabled += 1;
              continue;
            }
            logger.warn(`Could not fetch 24/7 voice channel for guild ${guildId}: ${error?.message}`);
            continue;
          }
        }

        if (!voiceChannel) {
          logger.warn(`Auto-disabling 24/7 for guild ${guildId}: voice channel ${stay247.voiceChannelId} missing.`);
          await disableStay247(this.client.db, guildId);
          disabled += 1;
          continue;
        }

        try {
          const player = existing || this.lavalink.createPlayer({
            guildId,
            voiceChannelId: stay247.voiceChannelId,
            textChannelId: stay247.textChannelId || undefined,
            volume: config.defaultVolume,
            selfDeaf: true,
            selfMute: false,
            instaUpdateFiltersFix: true,
          });
          player.setData?.('autoplay', Boolean(config.autoplay));
          await player.connect();
          restored += 1;
        } catch (error) {
          logger.warn(`Failed to restore 24/7 player in guild ${guildId}: ${error?.message}`);
        }
      }
    } finally {
      this.restoring247 = false;
    }

    if (restored > 0 || disabled > 0) {
      logger.info(`24/7 voice restore complete: restored=${restored}, autoDisabled=${disabled}`);
    }
    return { restored, disabled };
  }

  getNodeDiagnostics() {
    const nodesMap = this.lavalink?.nodeManager?.nodes;
    if (!nodesMap) {
      return this.nodeConfigs.map((cfg) => ({
        id: cfg.id,
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        connected: false,
        state: 'NOT_INITIALIZED',
        ping: -1,
        players: 0,
        playingPlayers: 0,
        cpuLoad: 0,
        memoryUsedMb: 0,
        uptimeMs: 0,
        version: 'unknown',
        daveReady: false,
        daveWarning: 'Node not initialized yet',
      }));
    }

    const list = [];
    for (const node of nodesMap.values()) {
      const id = node.id || node.options?.id || 'unknown';
      const dave = checkDaveReadiness(node.info);
      const stats = node.stats || {};
      const memUsed = stats.memory?.used ? Math.round((stats.memory.used / 1024 / 1024) * 10) / 10 : 0;
      const cpuLoad = stats.cpu?.lavalinkLoad ? Math.round(stats.cpu.lavalinkLoad * 1000) / 10 : 0;

      list.push({
        id,
        host: node.options?.host || 'unknown',
        port: node.options?.port || 0,
        secure: Boolean(node.options?.secure),
        connected: Boolean(node.connected),
        state: node.connected ? 'CONNECTED' : (node.reconnectionState || 'DISCONNECTED'),
        ping: typeof node.heartBeatPing === 'number' ? Math.round(node.heartBeatPing) : -1,
        players: Number(stats.players) || 0,
        playingPlayers: Number(stats.playingPlayers) || 0,
        cpuLoad,
        memoryUsedMb: memUsed,
        uptimeMs: Number(stats.uptime) || 0,
        version: dave.version,
        daveReady: dave.daveReady,
        daveWarning: dave.warning,
      });
    }
    return list;
  }

  getSummary() {
    const diagnostics = this.getNodeDiagnostics();
    const connectedCount = diagnostics.filter((d) => d.connected).length;
    const activePlayers = this.lavalink?.players?.size ?? 0;
    return {
      configured: this.configured,
      connectedCount,
      totalCount: diagnostics.length,
      activePlayers,
      useable: this.useable,
    };
  }

  async reconnectNodes(nodeId = null) {
    const nm = this.lavalink?.nodeManager;
    if (!nm) return { reconnected: 0, message: 'Lavalink is not configured.' };

    if (nodeId) {
      const node = nm.getNode?.(nodeId) ?? nm.nodes?.get?.(nodeId);
      if (!node) return { reconnected: 0, message: `Node "${nodeId}" not found.` };
      this.clearReconnectTimer(nodeId);
      this.reconnectAttempts.delete(nodeId);
      node.disconnect?.('OwnerReconnect');
      node.connect?.();
      return { reconnected: 1, message: `Reconnect triggered for node \`${nodeId}\`.` };
    }

    for (const id of [...this.reconnectTimers.keys()]) {
      this.clearReconnectTimer(id);
    }
    this.reconnectAttempts.clear();

    if (typeof nm.reconnectAll === 'function') {
      const count = await nm.reconnectAll();
      return { reconnected: count, message: `Reconnect triggered for ${count} node(s).` };
    }

    let count = 0;
    for (const node of nm.nodes?.values?.() ?? []) {
      node.connect?.();
      count += 1;
    }
    return { reconnected: count, message: `Reconnect triggered for ${count} node(s).` };
  }

  async shutdown() {
    this.shuttingDown = true;

    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();

    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    this.reconnectAttempts.clear();

    if (!this.lavalink) return;

    const players = [...(this.lavalink.players?.values?.() ?? [])];
    await Promise.allSettled(
      players.map(async (player) => {
        await this.panels.retirePanel(this.client, player.guildId, { disableOnly: true });
        if (player.voiceChannelId) {
          await clearVoiceChannelStatus(this.client, player.voiceChannelId);
        }
        await player.destroy('Shutdown');
      }),
    );

    if (typeof this.lavalink.nodeManager?.disconnectAll === 'function') {
      await this.lavalink.nodeManager.disconnectAll(false, true);
    }
  }
}
