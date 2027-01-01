import { setTimeout as delay } from 'node:timers/promises';
import { countHumanListeners } from './djGuard.js';
import { FilterManager, LavalinkManager, LavalinkNode, Player } from 'lavalink-client';
import { z } from 'zod';
import { booleanFlag, dynamicApiUrl } from '../config/env.js';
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
export const MAX_RECONNECT_DELAY_MS = 300_000;
const RETRY_MULTIPLIERS = [1, 3, 9, 24, 60];
const FAILURE_THRESHOLD = 3;
const QUARANTINE_MS = 20 * 60_000;
const CONNECTION_FAILURE = /\b(ENOTFOUND|ECONNREFUSED|ETIMEDOUT)\b/;
const MAX_DYNAMIC_NODES = 16;
const MAX_RESPONSE_BYTES = 64 * 1024;

const URL_REGEX = /^https?:\/\//i;
const EXPLICIT_SOURCE_PREFIX_REGEX = /^[a-z0-9]+search:/i;
const YOUTUBE_PREFIX_REGEX = /^ytm?search:/i;

const RawNodeSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  host: z.string().trim().min(1),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  authorization: z.string().trim().min(1),
  secure: booleanFlag.default(false),
  regions: z.array(z.string()).optional(),
  retryAmount: z.coerce.number().int().min(1).max(50).optional(),
  retryDelay: z.coerce.number().int().min(500).max(60_000).optional(),
});

function normalizeNodeEntry(raw, index) {
  const parsed = RawNodeSchema.parse(raw);
  return {
    id: parsed.id || `node-${index + 1}`,
    host: parsed.host,
    port: parsed.port ?? (parsed.secure ? 443 : 2333),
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
  const encoded = env?.LAVALINK_NODES_BASE64?.trim();
  if (encoded && !z.base64().safeParse(encoded).success) throw new Error('Invalid LAVALINK_NODES_BASE64');
  const rawJson = encoded ? Buffer.from(encoded, 'base64').toString('utf8') : env?.LAVALINK_NODES?.trim();
  if (rawJson) {
    let parsed;
    try {
      // Preserve valid escapes in credentials. Repair panel quoting only on parse failure.
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        // Strip only the panel's extra slashes, preserving escaped quotes inside passwords.
        const quote = rawJson.match(/\\+"/)?.[0];
        if (!quote) throw new Error();
        parsed = JSON.parse(rawJson.replaceAll(quote, '"'));
      }
      if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    } catch {
      throw new Error(encoded ? 'Invalid LAVALINK_NODES_BASE64 JSON' : 'Invalid LAVALINK_NODES JSON');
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
        port: env?.LAVALINK_PORT || undefined,
        authorization,
        secure: typeof env.LAVALINK_SECURE === 'string' ? env.LAVALINK_SECURE.trim() || false : env.LAVALINK_SECURE,
      },
      0,
    ),
  ];
}

const dynamicNodes = z.array(RawNodeSchema.extend({
  host: z.string().trim().max(253).regex(/^[a-z0-9][a-z0-9.-]*$/i),
  authorization: z.string().trim().max(512).regex(/^[\x20-\x7e]+$/),
  id: z.string().regex(/^[\w.-]{1,64}$/).optional(),
})).min(1).max(MAX_DYNAMIC_NODES);

export async function fetchDynamicNodes(endpoint) {
  const url = dynamicApiUrl.parse(endpoint);
  const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error('Unavailable or oversized Lavalink node list');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error('Lavalink node list exceeds 64 KiB');
    chunks.push(chunk);
  }
  const entries = dynamicNodes.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  return entries.map((entry, index) => {
    const node = normalizeNodeEntry(entry, index);
    if (!entry.id) node.id = `${node.host.slice(0, 58)}-${node.port}`;
    return node;
  });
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
    if (typeof v === 'string') return checkDaveReadiness(v);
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

function hasVoice(player) {
  return Boolean(player.voice?.endpoint && player.voice?.sessionId && player.voice?.token);
}

function playerContext(player) {
  return `guildId=${player?.guildId} nodeId=${player?.node?.id ?? player?.node?.options?.id ?? 'unknown'}`;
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

class MusicFilters extends FilterManager {
  applyPlayerFilters() {
    // changeNode in 2.11.3 fires this promise without awaiting it. Keep the
    // original rejection visible to callers that do await filter changes.
    const result = super.applyPlayerFilters();
    result.catch(error => logger.warn(`Lavalink filter update failed: ${error.message}`));
    return result;
  }
}

export class MusicManager {
  constructor(client, {
    nodes = null,
    dynamicApi = process.env.LAVALINK_DYNAMIC_API?.trim(),
    lavalinkFactory = null,
    idleTimeoutMs = IDLE_DISCONNECT_MS,
    reconnectBaseDelayMs = BASE_RECONNECT_DELAY_MS,
  } = {}) {
    this.client = client;
    this.nodeConfigs = [...(nodes ?? parseLavalinkNodes(process.env))];
    this.dynamicApi = dynamicApi;
    this.staticCount = this.nodeConfigs.length;
    this.nextDiscovery = 0;
    this.lavalinkFactory = lavalinkFactory;
    this.idleTimeoutMs = idleTimeoutMs;
    this.reconnectBaseDelayMs = reconnectBaseDelayMs;

    this.lavalink = null;
    this.panels = new ControlPanelTracker();
    this.idleTimers = new Map();
    this.retired = new WeakSet();
    this.awaitingSession = new WeakSet();
    this.enqueueTasks = new WeakMap();
    this.staleVoice = new WeakSet();
    this.voiceSessions = new WeakMap();
    this.initialJoin = new WeakSet();
    this.resettingVoice = new WeakSet();
    this.pendingVoiceServer = new WeakMap();
    this.voiceUpdates = new WeakMap();
    this.reconnectTimers = new Map();
    this.reconnectAttempts = new Map();
    this.dnsFailures = new Map();
    this.restoring247 = false;
    this.shuttingDown = false;
  }

  get configured() {
    return this.nodeConfigs.length > 0 || Boolean(this.dynamicApi);
  }

  get useable() {
    return Boolean(!this.shuttingDown && this.lavalink?.useable && this.getHealthyNodes().length);
  }

  createLavalinkInstance(clientData) {
    const music = this;
    const options = {
      nodes: this.nodeConfigs.map((node) => ({ ...node })),
      sendToShard: (guildId, payload) => {
        return this.client.guilds?.cache?.get?.(guildId)?.shard?.send?.(payload);
      },
      client: clientData,
      autoSkip: true,
      // Only one migration path. Node.close also migrates when autoMove is true.
      autoMove: false,
      playerClass: class MusicPlayer extends Player {
        filterManager = new MusicFilters(this);

        async destroy(...args) {
          // destroy() clears voiceChannelId and may fail before playerDestroy.
          music.cleanupPlayer(this, this.voiceChannelId);
          return super.destroy(...args);
        }
      },
      catchLifeCycleRejections: true,
      playerOptions: {
        defaultSearchPlatform: 'ytsearch',
        clientBasedPositionUpdateInterval: 500,
        requesterTransformer: transformRequester,
        onDisconnect: {
          autoReconnect: false,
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
    this.initializing ??= this.initializeLavalink().finally(() => { this.initializing = null; });
    return this.initializing;
  }

  async discoverNodes(startup = false) {
    if (!this.dynamicApi || this.shuttingDown || Date.now() < this.nextDiscovery) return;
    // Coalesce simultaneous failures and bound the number of remote nodes.
    if (!startup) this.nextDiscovery = Date.now() + 60_000;
    try {
      const configs = await fetchDynamicNodes(this.dynamicApi);
      for (const config of configs) {
        if (this.shuttingDown) return;
        if (this.nodeConfigs.length >= this.staticCount + MAX_DYNAMIC_NODES) break;
        if (this.nodeConfigs.some(n => n.id === config.id || (n.host === config.host && n.port === config.port))) continue;
        this.nodeConfigs.push(config);
        if (this.lavalink) {
          const node = this.manageNode(this.lavalink.nodeManager.createNode(config));
          await this.connectNode(node);
        }
      }
    } catch {
      // API URLs, response fragments and schema errors may contain credentials.
      logger.warn('Lavalink discovery failed. Keeping previously configured nodes.');
    }
  }

  async initializeLavalink() {
    await this.discoverNodes(true);
    if (!this.nodeConfigs.length || this.shuttingDown) return false;
    const clientData = {
      id: this.client.user?.id || this.client.config?.bot?.clientId || '',
      username: this.client.user?.username || 'YurisChamber',
    };

    this.lavalink = this.createLavalinkInstance(clientData);
    this.attachListeners();
    await this.lavalink.init(clientData);
    if (!this.lavalink.initiated) return false;
    logger.info(`MusicManager initialized with ${this.nodeConfigs.length} Lavalink node(s)`);
    return true;
  }

  sendRawData(packet) {
    if (!this.lavalink?.initiated) return;
    try {
      // lavalink-client drops server updates received before the session ID.
      const player = this.getPlayer(packet?.d?.guild_id);
      if (player && packet.t === 'VOICE_SERVER_UPDATE' && !player.voice?.sessionId) {
        this.pendingVoiceServer.set(player, packet);
        return;
      }
      const maybePromise = this.lavalink.sendRawData(packet);
      if (player && packet.t === 'VOICE_SERVER_UPDATE' && maybePromise?.then) {
        // The client populates player.voice before the node acknowledges the
        // PATCH. A rejected update must never count as a working handshake.
        this.voiceUpdates.set(player, maybePromise);
        maybePromise.then(() => {
          if (this.voiceUpdates.get(player) === maybePromise) this.voiceUpdates.delete(player);
        }, () => {
          if (this.voiceUpdates.get(player) !== maybePromise) return;
          this.voiceUpdates.delete(player);
          this.staleVoice.add(player);
        });
      }
      if (player && packet.t === 'VOICE_STATE_UPDATE' && packet.d.user_id === this.client.user.id
          && packet.d.channel_id && this.pendingVoiceServer.has(player)) {
        const pending = this.pendingVoiceServer.get(player);
        this.pendingVoiceServer.delete(player);
        Promise.resolve(maybePromise).then(() => {
          if (this.isCurrent(player) && player.voice?.sessionId === packet.d.session_id) this.sendRawData(pending);
        }).catch(() => {}); // original rejection is logged below
      }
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
      for (const node of nm.nodes.values()) this.manageNode(node);
      // /info (connect) and the WebSocket ready packet can arrive in either order.
      nm.on('raw', (node, payload) => {
        if (payload?.op !== 'ready') return;
        // The client assigns sessionId just after emitting raw.
        queueMicrotask(() => {
          const reconnect = this.awaitingSession.delete(node);
          if (!node.connected || this.shuttingDown) return;
          if (reconnect) this.markNodeStale(node);
          if (reconnect && !payload.resumed) {
            this.restoreNodePlayers(node).catch(error => logger.warn('Player recovery failed:', error));
          }
          if (node.info) this.onNodeReady(node);
        });
      });
      nm.on('connect', (node) => {
        const nodeId = node?.id || node?.options?.id;
        this.clearReconnectTimer(nodeId);
        this.reconnectAttempts.delete(nodeId);
        this.dnsFailures.delete(nodeId);
        logger.info(`Lavalink node connected: ${nodeId}`);

        const dave = checkDaveReadiness(node.info);
        if (!dave.daveReady) logger.warn(`Lavalink node ${nodeId}: ${dave.warning}`);
        if (node.sessionId && !this.awaitingSession.has(node)) this.onNodeReady(node);
      });

      nm.on('reconnecting', node => this.markNodeStale(node));
      nm.on('disconnect', (node, reason) => {
        this.markNodeStale(node);
        const nodeId = node?.id || node?.options?.id;
        if (this.shuttingDown) return;
        if (!this.dnsFailures.has(nodeId)) {
          logger.warn(`Lavalink node disconnected: ${nodeId} (${reason?.code ?? 'no-code'} ${reason?.reason ?? ''})`);
        }
        if (this.dynamicApi && reason?.reason !== 'OwnerReconnect' && !this.getHealthyNodes().length) void this.discoverNodes();

        // 2.11.3 leaves the old sessionId on the node until the next ready packet.
        this.awaitingSession.add(node);
        this.migrateNodePlayers(nodeId).catch((error) => {
          logger.error(`Player migration failed after node ${nodeId} disconnect:`, error);
        });
        if (reason?.reason !== 'OwnerReconnect' && typeof node.reconnect !== 'function') this.scheduleNodeReconnect(node);
      });

      nm.on('error', (node, error) => {
        this.markNodeStale(node);
        const nodeId = node?.id || node?.options?.id;
        if (this.shuttingDown) return;
        this.recordFailure(node, error);
        if (!nodeId) return;
        if (node.connected && !node.info && node.disconnect) {
          // Failed /info on an open socket. Close normally before the client's
          // error path attempts an invalid WebSocket close code (500).
          node.disconnect('InfoUnavailable');
          this.scheduleNodeReconnect(node);
        } else if (!node.connected && !node.isNodeReconnecting && (node instanceof LavalinkNode || typeof node.reconnect !== 'function')) {
          this.scheduleNodeReconnect(node);
        }
      });

      nm.on('destroy', (node, reason) => {
        if (reason === 'NodeReconnectFail') this.scheduleNodeReconnect(node);
      });
    }

    if (this.lavalink?.on) {
      this.lavalink.on('error', error => logger.error('Lavalink manager error:', error));
      const listen = (event, handler) => this.lavalink.on(event, (...args) => {
        handler(...args).catch(error => logger.warn(`Lavalink ${event} failed: ${error.message}`));
      });
      listen('trackStart', async (player, track) => {
        if (!this.isCurrent(player)) return;
        if (this.countHumanListenersInPlayerChannel(player) !== 0) this.clearIdleTimer(player.guildId);
        const guildConfig = await this.safeGetGuildConfig(player.guildId);
        if (!this.isCurrent(player) || player.queue.current !== track) return;
        if (this.countHumanListenersInPlayerChannel(player) === 0 && !guildConfig?.stay247?.enabled) {
          this.scheduleIdleDisconnect(player.guildId, true);
        }
        if (guildConfig) {
          player.setData?.('autoplay', Boolean(guildConfig.autoplay));
        }

        await this.panels.sendOrReplace(this.client, player, guildConfig);

        if (!this.isCurrent(player) || player.queue.current !== track) return;
        if (guildConfig?.vcStatusEnabled !== false && player.voiceChannelId && track?.info?.title) {
          const status = `Playing: ${track.info.title}${track.info.author ? ` - ${track.info.author}` : ''}`;
          await updateVoiceChannelStatus(this.client, player.voiceChannelId, status);
        }
      });

      this.lavalink.on('trackError', (player, track, payload) => {
        logger.warn(`trackError ${playerContext(player)} reason=${payload?.exception?.message ?? payload?.error ?? payload?.message ?? 'unknown'}`);
      });
      this.lavalink.on('trackStuck', (player, track, payload) => {
        logger.warn(`trackStuck ${playerContext(player)} reason=${payload?.reason ?? 'threshold exceeded'} threshold=${payload?.thresholdMs}ms`);
      });
      this.lavalink.on('playerSocketClosed', (player, payload) => {
        logger.warn(`playerSocketClosed ${playerContext(player)} code=${payload?.code} reason=${payload?.reason ?? 'unknown'}`);
        if (player && [4006, 4014, 4017].includes(Number(payload?.code))) this.staleVoice.add(player);
      });

      listen('queueEnd', async player => {
        if (!this.isCurrent(player) || player.queue.current) return;
        const guildConfig = await this.safeGetGuildConfig(player.guildId);
        if (!this.isCurrent(player) || player.queue.current) return;
        if (!guildConfig?.stay247?.enabled) this.scheduleIdleDisconnect(player.guildId);
        await Promise.all([
          clearVoiceChannelStatus(this.client, player.voiceChannelId),
          this.panels.retirePanel(this.client, player.guildId, { disableOnly: true }),
        ]);
      });

      this.lavalink.on('playerDestroy', player => this.cleanupPlayer(player));
      listen('playerDisconnect', (player, channelId) => this.handleBotDisconnect(player, channelId));
    }
  }

  markNodeStale(node) {
    for (const player of this.lavalink.players.values()) {
      if (player.node === node) this.staleVoice.add(player);
    }
  }

  needsVoiceReset(player) {
    return this.staleVoice.has(player) || !hasVoice(player)
      || (player.voice?.channelId && player.voice.channelId !== player.voiceChannelId)
      || (this.voiceSessions.has(player) && this.voiceSessions.get(player) !== player.node?.sessionId);
  }

  // Serialize resets with queue submissions. A second request must observe the
  // first request's current track and cannot consume another queue entry.
  async runPlayerTask(player, operation) {
    const previous = this.enqueueTasks.get(player) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(() => {
      if (!this.isCurrent(player)) throw new Error('Playback ended during search.');
      return operation();
    });
    this.enqueueTasks.set(player, task);
    try {
      return await task;
    } finally {
      if (this.enqueueTasks.get(player) === task) this.enqueueTasks.delete(player);
    }
  }

  async waitForVoice(player, channelId) {
    // connect() only sends the gateway request. Wait for both Discord packets.
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!this.isCurrent(player) || this.awaitingSession.has(player.node)
          || this.staleVoice.has(player) || player.voiceChannelId !== channelId) break;
      if (!this.voiceUpdates.has(player) && hasVoice(player) && (!player.voice.channelId || player.voice.channelId === channelId)) {
        this.voiceSessions.set(player, player.node?.sessionId);
        return;
      }
      await delay(50);
    }
    throw new Error('Voice handshake failed. Please try /reconnect.');
  }

  async resetVoice(player) {
    const channelId = player.voiceChannelId ?? player.options?.voiceChannelId;
    if (!channelId || this.awaitingSession.has(player.node) || player.node?.connected === false) {
      throw new Error('The voice channel or audio node is unavailable.');
    }
    const current = player.queue.current;
    const paused = player.paused;
    const position = current?.info?.isSeekable && player.position < current.info.duration ? player.position : 0;
    this.resettingVoice.add(player);
    this.initialJoin.delete(player);
    try {
      await player.disconnect();
      await delay(350);
      if (!this.isCurrent(player) || this.awaitingSession.has(player.node)) throw new Error('Playback ended during reconnect.');
      this.pendingVoiceServer.delete(player);
      this.voiceUpdates.delete(player);
      this.staleVoice.delete(player);
      player.voice = {};
      if (player.options) player.options.voiceChannelId = channelId;
      player.voiceChannelId = channelId;
      await player.connect();
      await this.waitForVoice(player, channelId);
      if (current && player.queue.current === current) {
        await player.play({ position, paused, voice: player.voice });
        await player.filterManager?.applyPlayerFilters?.();
      }
    } catch (error) {
      this.staleVoice.add(player);
      throw error;
    } finally {
      this.resettingVoice.delete(player);
    }
  }

  reconnectVoice(player, { force = true, idleOnly = false } = {}) {
    return this.runPlayerTask(player, async () => {
      if (idleOnly && (player.playing || player.paused || player.queue.current)) return false;
      if (force || this.needsVoiceReset(player)) await this.resetVoice(player);
      return true;
    });
  }

  async restoreNodePlayers(node) {
    for (const player of this.lavalink.players.values()) {
      if (!this.isCurrent(player) || player.node !== node || !player.queue.current) continue;
      if (!node.connected || this.awaitingSession.has(node)) return;
      try {
        await this.reconnectVoice(player, { force: false });
      } catch (error) {
        logger.warn(`Could not restore player ${player.guildId}: ${error.message}`);
      }
    }
  }

  onNodeReady(node) {
    if (this.shuttingDown || !node.connected || !node.sessionId) return;
    this.restore247Guilds().catch(error => logger.error('Failed to restore 24/7 voice guilds:', error));
    const offline = new Set();
    for (const player of this.lavalink.players.values()) {
      if (player.node && !player.node.connected) offline.add(player.node.id);
    }
    for (const id of offline) {
      this.migrateNodePlayers(id).catch(error => logger.warn(`Could not recover players from ${id}: ${error.message}`));
    }
  }

  isCurrent(player) {
    return !this.shuttingDown && !this.retired.has(player) && this.getPlayer(player.guildId) === player;
  }

  cleanupPlayer(player, channelId = player.voiceChannelId ?? player.options?.voiceChannelId) {
    if (this.retired.has(player)) return;
    this.retired.add(player);
    const current = this.getPlayer(player.guildId);
    if (current && current !== player) return;
    this.clearIdleTimer(player.guildId);
    void this.panels.retirePanel(this.client, player.guildId);
    if (channelId) void clearVoiceChannelStatus(this.client, channelId);
  }

  async handleBotDisconnect(player, channelId) {
    if (this.resettingVoice.has(player)) return;
    if (!this.isCurrent(player) || (player.voiceChannelId && player.voiceChannelId !== channelId)) return;
    this.cleanupPlayer(player, channelId);
    await player.destroy('Disconnected', false);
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
    return countHumanListeners(channel);
  }

  async updateVoiceIdle(player) {
    const { guildId } = player;
    if (this.countHumanListenersInPlayerChannel(player) !== 0) {
      this.clearIdleTimer(guildId);
      return;
    }
    if (this.idleTimers.has(guildId)) return;
    const config = await this.safeGetGuildConfig(guildId);
    if (!this.isCurrent(player) || config?.stay247?.enabled) return;
    if (this.countHumanListenersInPlayerChannel(player) === 0) this.scheduleIdleDisconnect(guildId, true);
  }

  scheduleIdleDisconnect(guildId, emptyVoice = false) {
    const player = this.getPlayer(guildId);
    if (!player || !this.isCurrent(player) || this.idleTimers.has(guildId)) return;

    const timer = setTimeout(async () => {
      try {
        const config = await this.safeGetGuildConfig(guildId);
        if (this.idleTimers.get(guildId) !== timer || !this.isCurrent(player)) return;
        if (config?.stay247?.enabled) return;
        if (!config && this.client.db) {
          // A transient read failure must neither disconnect a 24/7 player nor strand an empty room.
          this.idleTimers.delete(guildId);
          this.scheduleIdleDisconnect(guildId, emptyVoice);
          return;
        }
        const empty = this.countHumanListenersInPlayerChannel(player) === 0;
        if (!empty && (emptyVoice || player.playing || player.paused || player.queue.current)) return;
        await player.destroy('IdleTimeout');
      } catch (error) {
        logger.warn(`Idle disconnect failed for guild ${guildId}: ${error.message}`);
      } finally {
        if (this.idleTimers.get(guildId) === timer) this.idleTimers.delete(guildId);
      }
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

  // 2.11.3 calls reconnect() from socket close/error. Route that public
  // entry point through one cancellable timer, including newly added nodes.
  manageNode(node) {
    if (node instanceof LavalinkNode) node.reconnect = () => this.scheduleNodeReconnect(node);
    return node;
  }

  recordFailure(node, error) {
    if (this.shuttingDown) return;
    const id = node?.id || node?.options?.id;
    const now = Date.now();
    const failure = this.dnsFailures.get(id) ?? { count: 0, until: 0 };
    if (failure.until > now) return;
    const code = [error?.code, error?.cause?.code, error?.message, error?.cause?.message]
      .map(value => CONNECTION_FAILURE.exec(value)?.[1]).find(Boolean);
    if (id && code) {
      failure.count++;
      this.dnsFailures.set(id, failure);
      // A failed probe after quarantine continues the streak until a successful connect.
      if (failure.count >= FAILURE_THRESHOLD) {
        failure.until = now + QUARANTINE_MS;
        this.clearReconnectTimer(id);
        logger.warn(`Lavalink node ${id}: ${failure.count} consecutive connection failures (${code}). Quarantined for 20 minutes.`);
      }
      this.scheduleNodeReconnect(node);
    } else {
      this.dnsFailures.delete(id);
      logger.error(`Lavalink node error (${id}): ${error?.message || node?.message || error}`);
    }
  }

  async connectNode(node) {
    try {
      await node.connect();
    } catch (error) {
      this.recordFailure(node, error);
      this.scheduleNodeReconnect(node);
    }
  }

  scheduleNodeReconnect(node) {
    const nodeId = node?.id || node?.options?.id;
    if (!nodeId || this.shuttingDown || this.reconnectTimers.has(nodeId)) return;

    const attempt = (this.reconnectAttempts.get(nodeId) || 0) + 1;
    this.reconnectAttempts.set(nodeId, attempt);
    const multiplier = RETRY_MULTIPLIERS[Math.min(attempt, RETRY_MULTIPLIERS.length) - 1];
    const backoff = Math.min(this.reconnectBaseDelayMs * multiplier, MAX_RECONNECT_DELAY_MS);
    const delay = Math.max(backoff, (this.dnsFailures.get(nodeId)?.until ?? 0) - Date.now());

    const timer = setTimeout(async () => {
      if (this.reconnectTimers.get(nodeId) !== timer) return;
      this.reconnectTimers.delete(nodeId);
      if (this.shuttingDown || node.connected || node.isNodeReconnecting) return;
      try {
        const nm = this.lavalink.nodeManager;
        // After exhausting its native retries the node removes itself.
        const target = nm.nodes.get(nodeId) ?? this.manageNode(nm.createNode?.(node.options) ?? node);
        if (!target.connected && !target.isNodeReconnecting && target.socket?.readyState !== 0) await this.connectNode(target);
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

    const candidates = this.getHealthyNodes().filter(n => n.id !== failedNodeId);
    if (candidates.length === 0) return 0;

    let migrated = 0;

    for (const player of this.lavalink.players.values()) {
      const currentNodeId = player.node?.id || player.node?.options?.id;
      if (currentNodeId !== failedNodeId) continue;

      for (const target of candidates) {
        if (!this.isCurrent(player) || !target.connected || !target.sessionId || this.awaitingSession.has(target)) continue;
        try {
          await player.changeNode(target, false);
          migrated += 1;
          break;
        } catch (error) {
          logger.warn(`Failed to migrate player ${player.guildId} from ${failedNodeId} to ${target.id}: ${error?.message}`);
        }
      }
    }
    return migrated;
  }

  getHealthyNodes() {
    const nm = this.lavalink?.nodeManager;
    if (!nm) return [];
    return nm.leastUsedNodes('players').filter(node =>
      node.connected && node.info && node.sessionId && !this.awaitingSession.has(node)
      && !(this.dnsFailures.get(node.id)?.until > Date.now()));
  }

  getPlayer(guildId) {
    return this.lavalink?.getPlayer?.(guildId) ?? this.lavalink?.players?.get?.(guildId) ?? null;
  }

  async getOrCreatePlayer({ guildId, voiceChannelId, textChannelId }) {
    if (!this.useable) {
      throw new Error('No Lavalink audio nodes are currently connected.');
    }

    const guildConfig = await this.safeGetGuildConfig(guildId);
    let player = this.getPlayer(guildId);
    if (player && this.resettingVoice.has(player)) await this.enqueueTasks.get(player);
    if (player && (player.voiceChannelId !== voiceChannelId || !this.isCurrent(player))) {
      throw new Error('Voice channel changed. Please try again.');
    }

    if (!player) {
      const [node] = this.getHealthyNodes();
      if (!node) throw new Error('No Lavalink audio nodes are currently ready.');
      player = this.lavalink.createPlayer({
        node,
        guildId,
        voiceChannelId,
        textChannelId,
        volume: guildConfig?.defaultVolume ?? 60,
        selfDeaf: true,
        selfMute: false,
        instaUpdateFiltersFix: true,
      });
      this.initialJoin.add(player);
      this.voiceSessions.set(player, node.sessionId);
      if (guildConfig) player.setData?.('autoplay', Boolean(guildConfig.autoplay));
      await player.connect();
    } else if (textChannelId && player.textChannelId !== textChannelId) {
      player.textChannelId = textChannelId;
    }

    return player;
  }

  async enqueue(player, tracks, guildConfig) {
    const started = await this.runPlayerTask(player, async () => {
      const wasIdle = !player.playing && !player.paused && !player.queue.current;
      if (wasIdle) {
        const joining = this.initialJoin.delete(player);
        if (!this.staleVoice.has(player) && ((joining && !hasVoice(player)) || this.voiceUpdates.has(player))) {
          await this.waitForVoice(player, player.voiceChannelId).catch(() => this.staleVoice.add(player));
          if (!this.isCurrent(player)) throw new Error('Playback ended during voice connection.');
        }
        if (this.needsVoiceReset(player)) await this.resetVoice(player);
      }
      await player.queue.add(tracks);
      if (wasIdle && this.isCurrent(player)) {
        this.voiceSessions.set(player, player.node?.sessionId);
        await player.play();
      }
      return wasIdle;
    });
    if (!started && this.isCurrent(player)) await this.panels.refresh(this.client, player, guildConfig);
    return started;
  }

  /**
   * Search or resolve tracks with automatic YouTube -> SoundCloud fallback.
   * Direct multi-source URLs (YouTube, Spotify, SoundCloud, Apple Music, Deezer)
   * are resolved natively by the Lavalink v4 node.
   */
  async searchWithFallback(player, rawQuery, requester, { deadline } = {}) {
    const trimmed = String(rawQuery || '').trim();
    if (!trimmed) {
      return { loadType: 'empty', tracks: [], playlist: null, exception: null, fallbackUsed: null };
    }

    const isUrl = URL_REGEX.test(trimmed);
    const hasExplicitPrefix = EXPLICIT_SOURCE_PREFIX_REGEX.test(trimmed);
    const isExplicitYoutube = YOUTUBE_PREFIX_REGEX.test(trimmed);

    if (isUrl || (hasExplicitPrefix && !isExplicitYoutube)) {
      try {
        const result = await player.search({ query: trimmed, ...(isUrl && { source: 'link' }) }, requester);
        return { ...result, fallbackUsed: null };
      } catch (error) {
        return { loadType: 'error', tracks: [], exception: { message: error.message }, fallbackUsed: null };
      }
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

    // Do not start a fallback lookup or log partial input after autocomplete expires.
    if (this.shuttingDown || Date.now() >= deadline) return { loadType: 'empty', tracks: [] };
    if (!deadline) logger.warn(`Primary search (${primarySource}) failed for "${cleanQuery}" (${primaryError}); retrying via scsearch`);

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

      const recent = [lastTrack, ...(player.queue?.previous || []).slice(0, 15)];
      const alreadyPlayed = track => recent.some(previous =>
        (previous?.encoded && previous.encoded === track.encoded)
        || (previous?.info?.identifier && previous.info.identifier === track.info.identifier)
        || (previous?.info?.uri && previous.info.uri === track.info.uri)
        || (previous?.info?.isrc && previous.info.isrc === track.info.isrc));

      const query = lastTrack.info.author && lastTrack.info.author !== 'Unknown'
        ? `${lastTrack.info.author} ${lastTrack.info.title}`
        : lastTrack.info.title;

      const result = await this.searchWithFallback(player, query, {
        id: this.client.user?.id || 'autoplay',
        username: 'Autoplay',
      });

      const candidate = (result.tracks || []).find(
        t => t?.info?.identifier && !alreadyPlayed(t),
      );
      if (candidate && this.isCurrent(player) && !player.queue.current && !player.queue.tracks.length
          && player.getData?.('autoplay') !== false) {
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
        if (existing) {
          if (this.isCurrent(existing) && this.needsVoiceReset(existing) && existing.node?.connected
              && !this.awaitingSession.has(existing.node)) {
            try {
              await this.reconnectVoice(existing, { force: false });
              restored++;
            } catch (error) {
              logger.warn(`24/7 reconnect failed ${playerContext(existing)}: ${error.message}`);
            }
          }
          continue;
        }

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
          const [node] = this.getHealthyNodes();
          if (!node || this.shuttingDown) break;
          const player = this.lavalink.createPlayer({
            node,
            guildId,
            voiceChannelId: stay247.voiceChannelId,
            textChannelId: stay247.textChannelId || undefined,
            volume: config.defaultVolume,
            selfDeaf: true,
            selfMute: false,
            instaUpdateFiltersFix: true,
          });
          player.setData?.('autoplay', Boolean(config.autoplay));
          this.voiceSessions.set(player, node.sessionId);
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

      const quarantineUntil = this.dnsFailures.get(id)?.until ?? 0;
      const quarantined = quarantineUntil > Date.now();
      list.push({
        id,
        quarantined,
        quarantineUntil: quarantined ? quarantineUntil : null,
        reconnectAttempts: this.reconnectAttempts.get(id) ?? 0,
        host: node.options?.host || 'unknown',
        port: node.options?.port || 0,
        secure: Boolean(node.options?.secure),
        connected: Boolean(node.connected),
        state: quarantined ? 'QUARANTINED' : node.connected ? 'CONNECTED' : (node.reconnectionState || 'DISCONNECTED'),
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
    if (!this.lavalink && this.dynamicApi && !this.shuttingDown) {
      this.nextDiscovery = 0;
      const started = await this.init();
      return { reconnected: started ? this.nodeConfigs.length : 0, message: started ? 'Discovery retried.' : 'No nodes available.' };
    }
    const nm = this.lavalink?.nodeManager;
    if (!nm) return { reconnected: 0, message: 'Lavalink is not configured.' };

    const configs = this.nodeConfigs.filter(config => !nodeId || config.id === nodeId);
    if (!configs.length) return { reconnected: 0, message: `Node "${nodeId}" not found.` };
    let count = 0;
    for (const config of configs) {
      if (this.shuttingDown) break;
      // reconnectAll destroys active players, and throws on an empty registry.
      const node = nm.nodes.get(config.id) ?? this.manageNode(nm.createNode(config));
      if (node.isNodeReconnecting || node.socket?.readyState === 0) continue;
      this.clearReconnectTimer(config.id);
      this.reconnectAttempts.delete(config.id);
      this.dnsFailures.delete(config.id);
      if (node.connected) node.disconnect('OwnerReconnect');
      await this.connectNode(node);
      count++;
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
    this.dnsFailures.clear();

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

    const nm = this.lavalink.nodeManager;
    if (this.lavalink.useable) await nm.disconnectAll(true, true);
    // disconnectAll skips offline nodes and throws if none are online.
    for (const node of nm.nodes.values()) {
      if (!node.connected) node.destroy?.('Shutdown');
    }
  }
}
