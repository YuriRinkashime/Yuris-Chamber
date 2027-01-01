import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Client,
  Events,
  GatewayIntentBits,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { MongoClient } from 'mongodb';

// Keep suite 100% offline.
for (const key of ['DISCORD_TOKEN', 'CLIENT_ID', 'OWNER_IDS', 'OWNER_ID', 'MONGODB_URI', 'LAVALINK_NODES', 'LAVALINK_HOST']) {
  delete process.env[key];
}
Object.assign(process.env, { LOG_TO_FILE: 'false', LOG_LEVEL: 'error' });

const offline = () => { throw new Error('Unexpected live network call in offline test'); };
const loginMock = mock.method(Client.prototype, 'login', offline);
const mongoMock = mock.method(MongoClient.prototype, 'connect', offline);

after(() => {
  mock.restoreAll();
  assert.equal(loginMock.mock.callCount(), 0);
  assert.equal(mongoMock.mock.callCount(), 0);
});

import { logger } from '../src/utils/logger.js';
import interactionCreate from '../src/events/interactionCreate.js';
import voiceStateUpdate from '../src/events/voiceStateUpdate.js';
import loadEvents from '../src/handlers/loaders/events.js';
import { createInitialHelpMenu } from '../src/commands/Core/help.js';
import { createAllCommandsMenu, helpCategorySelectMenu } from '../src/handlers/help/helpSelectMenus.js';
import YurisChamber from '../src/app.js';
import { COMMAND_CATEGORY_WHITELIST, loadCommands } from '../src/handlers/loaders/commandLoader.js';
import loadInteractions from '../src/handlers/loaders/interactions.js';
import { CATEGORY_ICONS, CATEGORY_METADATA, SLASH_ONLY_CATEGORIES } from '../src/config/commands/commandCategories.js';
import { supportsPrefixExecution } from '../src/utils/messageAdapter.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import {
  MusicManager,
  checkDaveReadiness,
  parseLavalinkNodes,
} from '../src/music/musicManager.js';
import {
  DEFAULT_VOLUME,
  MAX_PLAYLISTS_PER_USER,
  MAX_TRACKS_PER_PLAYLIST,
  deleteUserPlaylist,
  disableStay247,
  getAllStay247Guilds,
  getGuildMusicConfig,
  getUserPlaylist,
  getUserPlaylists,
  saveUserPlaylist,
  updateGuildMusicConfig,
} from '../src/music/musicState.js';
import { evaluateMusicAccess } from '../src/music/djGuard.js';
import {
  FILTER_PRESETS,
  FILTER_PRESET_KEYS,
  applyFilterPreset,
  getActiveFilter,
} from '../src/music/filters.js';
import {
  LYRICS_MAX_BYTES,
  cleanTrackAuthor,
  cleanTrackTitle,
  fetchLyrics,
  paginateLyrics,
  parseArtistAndTitle,
} from '../src/music/lyricsService.js';
import {
  ControlPanelTracker,
  MUSIC_BUTTON_IDS,
  buildControlPanelButtons,
  buildControlPanelPayload,
  buildQueuePayload,
  clearVoiceChannelStatus,
  updateVoiceChannelStatus,
  validateMusicComponents,
} from '../src/music/controlPanel.js';
import {
  ComponentType,
  countV2Components,
  countV2TextChars,
  extractV2InteractiveComponents,
  extractV2Text,
} from '../src/utils/componentsV2.js';
import { parseSeekTime } from '../src/music/helpers.js';

function createFakeLavalinkManager() {
  const manager = new EventEmitter();
  manager.nodeManager = new EventEmitter();
  manager.nodeManager.nodes = new Map();
  manager.players = new Map();
  manager.initiated = false;
  manager.useable = false;

  manager.getPlayer = (guildId) => manager.players.get(guildId);
  manager.createPlayer = (opts) => {
    const data = new Map();
    const player = {
      guildId: opts.guildId,
      voiceChannelId: opts.voiceChannelId,
      textChannelId: opts.textChannelId ?? null,
      volume: opts.volume ?? 60,
      repeatMode: 'off',
      playing: false,
      paused: false,
      connected: false,
      position: 0,
      node: [...manager.nodeManager.nodes.values()].find((n) => n.connected) ?? null,
      queue: {
        current: null,
        tracks: [],
        previous: [],
        add: mock.fn(async (t) => {
          if (Array.isArray(t)) player.queue.tracks.push(...t);
          else player.queue.tracks.push(t);
          return player.queue.tracks.length;
        }),
        shuffle: mock.fn(async () => player.queue.tracks.length),
        shiftPrevious: mock.fn(async () => player.queue.previous.shift() ?? null),
      },
      getData: (k) => data.get(k),
      setData: (k, v) => { data.set(k, v); return player; },
      disconnect: mock.fn(async () => { player.connected = false; player.voiceChannelId = null; }),
      connect: mock.fn(async () => {
        player.connected = true;
        player.voice = { sessionId: 'session', endpoint: 'endpoint', token: 'token' };
        return player;
      }),
      play: mock.fn(async () => { player.playing = true; return player; }),
      pause: mock.fn(async () => { player.paused = true; return player; }),
      resume: mock.fn(async () => { player.paused = false; return player; }),
      skip: mock.fn(async () => player),
      stopPlaying: mock.fn(async () => { player.playing = false; player.queue.tracks = []; return player; }),
      setRepeatMode: mock.fn(async (m) => { player.repeatMode = m; return player; }),
      setVolume: mock.fn(async (v) => { player.volume = v; return player; }),
      seek: mock.fn(async (ms) => { player.position = ms; return player; }),
      destroy: mock.fn(async () => {
        manager.players.delete(player.guildId);
        manager.emit('playerDestroy', player, 'Destroyed');
      }),
      changeNode: mock.fn(async (newNode) => {
        player.node = newNode;
        return newNode.id;
      }),
      search: mock.fn(),
    };
    manager.players.set(opts.guildId, player);
    return player;
  };

  manager.nodeManager.leastUsedNodes = () =>
    [...manager.nodeManager.nodes.values()].filter((n) => n.connected);
  manager.nodeManager.getNode = (id) => manager.nodeManager.nodes.get(id);
  manager.nodeManager.disconnectAll = mock.fn(async () => manager.nodeManager.nodes.size);
  manager.nodeManager.reconnectAll = mock.fn(async () => manager.nodeManager.nodes.size);

  manager.init = mock.fn(async () => {
    if (manager.useable && !manager.nodeManager.nodes.size) {
      manager.nodeManager.nodes.set('fake', { id: 'fake', connected: true, sessionId: 'session', info: {} });
    }
    manager.initiated = true;
    return manager;
  });
  manager.sendRawData = mock.fn(async () => {});

  return manager;
}

test('All Music slash commands load, serialize within Discord limits, use guild-only contexts, and block prefix', async () => {
  assert.ok(COMMAND_CATEGORY_WHITELIST.has('Music'));
  assert.equal(CATEGORY_ICONS.Music, '🎵');
  assert.ok(SLASH_ONLY_CATEGORIES.has('Music'));
  assert.equal(CATEGORY_METADATA.Music.slashOnly, true);

  const musicDir = fileURLToPath(new URL('../src/commands/Music/', import.meta.url));
  const musicFiles = (await readdir(musicDir)).filter((f) => f.endsWith('.js'));
  assert.ok(musicFiles.length >= 18, `Expected >= 18 Music commands, found ${musicFiles.length}`);

  const client = {};
  const commands = await loadCommands(client);
  const expectedNames = [
    'play', 'pause', 'resume', 'skip', 'stop', 'queue', 'nowplaying',
    'seek', 'volume', 'loop', 'shuffle', 'autoplay', 'filter', 'lyrics',
    '247', 'dj', 'playlist', 'reconnect',
  ];

  const validateOptionTree = (opts, parentName) => {
    const seen = new Set();
    for (const opt of opts) {
      assert.match(opt.name, /^[-_\p{L}\p{N}]{1,32}$/u, `${parentName}.${opt.name}`);
      assert.equal(opt.name, opt.name.toLowerCase());
      assert.ok(opt.description && opt.description.length <= 100, `${parentName}.${opt.name} description`);
      assert.ok(!seen.has(opt.name), `Duplicate option ${opt.name}`);
      seen.add(opt.name);
      if (Array.isArray(opt.choices)) {
        assert.ok(opt.choices.length <= 25);
        for (const choice of opt.choices) {
          assert.ok(choice.name.length <= 100);
          assert.ok(String(choice.value).length <= 100);
        }
      }
      if (Array.isArray(opt.options)) {
        assert.ok(opt.options.length <= 25);
        validateOptionTree(opt.options, opt.name);
      }
    }
  };

  for (const name of expectedNames) {
    const cmd = commands.get(name);
    assert.ok(cmd, `Missing Music command /${name}`);
    assert.equal(cmd.category, 'Music');
    assert.equal(cmd.slashOnly, true);
    assert.equal(supportsPrefixExecution(cmd), false, `/${name} must not allow prefix execution`);

    const json = cmd.data.toJSON();
    assert.equal(json.name, name);
    assert.ok(json.description.length >= 1 && json.description.length <= 100);
    assert.deepEqual(json.contexts, [InteractionContextType.Guild], `/${name} must be guild-only`);
    if (json.options) validateOptionTree(json.options, name);
  }

  // Verify /owner nodes subcommand exists and serializes cleanly
  const ownerJson = commands.get('owner').data.toJSON();
  assert.ok(ownerJson.options.some((opt) => opt.name === 'nodes'));
});

test('LAVALINK_NODES JSON parsing, single-node fallback, DAVE v4.2+ check, multi-node failover, and YouTube->SoundCloud fallback', async () => {
  // Empty config -> no nodes
  assert.deepEqual(parseLavalinkNodes({}), []);

  // Multi-node JSON parsing
  const parsedMulti = parseLavalinkNodes({
    LAVALINK_NODES: JSON.stringify([
      { id: 'eu-1', host: 'eu.lava.test', port: 443, authorization: 'secret1', secure: true },
      { host: 'us.lava.test', port: '2333', authorization: 'secret2', secure: 'false' },
    ]),
  });
  assert.equal(parsedMulti.length, 2);
  assert.equal(parsedMulti[0].id, 'eu-1');
  assert.equal(parsedMulti[0].secure, true);
  assert.equal(parsedMulti[1].id, 'node-2');
  assert.equal(parsedMulti[1].port, 2333);
  assert.equal(parsedMulti[1].secure, false);

  // Single-node fallback parsing
  const parsedSingle = parseLavalinkNodes({
    LAVALINK_HOST: 'lava.local',
    LAVALINK_PORT: '2334',
    LAVALINK_PASSWORD: 'pw',
    LAVALINK_SECURE: 'true',
  });
  assert.equal(parsedSingle.length, 1);
  assert.equal(parsedSingle[0].id, 'main');
  assert.equal(parsedSingle[0].host, 'lava.local');
  assert.equal(parsedSingle[0].port, 2334);
  assert.equal(parsedSingle[0].authorization, 'pw');
  assert.equal(parsedSingle[0].secure, true);

  // Invalid JSON or missing password fails loudly
  assert.throws(() => parseLavalinkNodes({ LAVALINK_NODES: '{bad' }), /Invalid LAVALINK_NODES JSON/);
  assert.throws(() => parseLavalinkNodes({ LAVALINK_HOST: 'lava.local' }), /LAVALINK_PASSWORD/);

  // DAVE v4.2+ readiness checks
  assert.equal(checkDaveReadiness({ version: { major: 4, minor: 2, patch: 0, semver: '4.2.0' } }).daveReady, true);
  assert.equal(checkDaveReadiness('4.2.1').daveReady, true);
  const oldNode = checkDaveReadiness({ version: { major: 4, minor: 1, patch: 3, semver: '4.1.3' } });
  assert.equal(oldNode.daveReady, false);
  assert.match(oldNode.warning, /DAVE E2EE/);

  // Multi-node failover + YouTube -> SoundCloud search fallback
  const fakeLavalink = createFakeLavalinkManager();
  const node1 = {
    id: 'primary',
    sessionId: 'main-session',
    options: { id: 'primary', host: 'p.test', port: 443, secure: true },
    connected: true,
    heartBeatPing: 32,
    stats: { players: 1, playingPlayers: 1, uptime: 10000, cpu: { lavalinkLoad: 0.05 }, memory: { used: 50 * 1024 * 1024 } },
    info: { version: { major: 4, minor: 2, patch: 0, semver: '4.2.0' } },
    connect: mock.fn(),
    disconnect: mock.fn(),
  };
  const node2 = {
    id: 'backup',
    sessionId: 'ready-session',
    options: { id: 'backup', host: 'b.test', port: 2333, secure: false },
    connected: true,
    heartBeatPing: 48,
    stats: { players: 0, playingPlayers: 0, uptime: 10000, cpu: { lavalinkLoad: 0.02 }, memory: { used: 30 * 1024 * 1024 } },
    info: { version: { major: 4, minor: 1, patch: 0, semver: '4.1.0' } },
    connect: mock.fn(),
    disconnect: mock.fn(),
  };
  fakeLavalink.nodeManager.nodes.set('primary', node1);
  fakeLavalink.nodeManager.nodes.set('backup', node2);
  fakeLavalink.useable = true;

  const client = {
    user: { id: '123456789012345678', username: 'Yuri' },
    guilds: { cache: new Map() },
    db: new MemoryStorage(),
  };
  const manager = new MusicManager(client, {
    nodes: parsedMulti,
    lavalinkFactory: () => fakeLavalink,
    reconnectBaseDelayMs: 25,
  });
  await manager.init();

  // Diagnostics include DAVE warnings & node metrics
  const diags = manager.getNodeDiagnostics();
  assert.equal(diags.length, 2);
  assert.equal(diags.find((d) => d.id === 'primary').daveReady, true);
  assert.equal(diags.find((d) => d.id === 'backup').daveReady, false);

  // Create player on primary, then disconnect primary -> player migrates to backup
  const player = await manager.getOrCreatePlayer({
    guildId: '100000000000000001',
    voiceChannelId: '200000000000000001',
    textChannelId: '300000000000000001',
  });
  player.node = node1;
  node1.connected = false;
  fakeLavalink.nodeManager.emit('disconnect', node1, { code: 1006, reason: 'closed' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(player.changeNode.mock.callCount(), 1);
  assert.equal(player.node.id, 'backup');
  assert.ok(node1.connect.mock.callCount() >= 1, 'Expected backoff reconnect attempt on disconnected node');

  // Search fallback: YouTube error -> SoundCloud retry succeeds
  const searchCalls = [];
  player.search = mock.fn(async (queryObj) => {
    searchCalls.push(queryObj);
    if (queryObj.source === 'ytsearch') {
      return { loadType: 'error', tracks: [], playlist: null, exception: { message: 'Sign in to confirm you are not a bot' } };
    }
    if (queryObj.source === 'scsearch') {
      return {
        loadType: 'search',
        tracks: [{ info: { title: 'Fallback Song', author: 'Artist', duration: 180000, uri: 'https://soundcloud.com/a/b', identifier: 'sc1' } }],
        playlist: null,
        exception: null,
      };
    }
    return {
      loadType: 'track',
      tracks: [{ info: { title: 'Spotify Song', author: 'SP', duration: 200000, uri: queryObj.query, identifier: 'sp1' } }],
      playlist: null,
      exception: null,
    };
  });

  const fallbackRes = await manager.searchWithFallback(player, 'lofi beats', { id: '999' });
  assert.equal(fallbackRes.fallbackUsed, 'scsearch');
  assert.equal(fallbackRes.tracks[0].info.title, 'Fallback Song');
  assert.equal(searchCalls[0].source, 'ytsearch');
  assert.equal(searchCalls[1].source, 'scsearch');

  // Direct multi-source URL passes straight through without prefixing
  const spotifyRes = await manager.searchWithFallback(player, 'https://open.spotify.com/track/abc123', { id: '999' });
  assert.equal(spotifyRes.fallbackUsed, null);
  assert.equal(spotifyRes.tracks[0].info.title, 'Spotify Song');

  await manager.shutdown();
  assert.equal(fakeLavalink.nodeManager.disconnectAll.mock.callCount(), 1);
});

test('App wires GuildVoiceStates intent, forwards raw packets, and shuts down music before Discord and Mongo', async () => {
  process.env.LAVALINK_HOST = 'lava.offline.test';
  process.env.LAVALINK_PASSWORD = 'secret';

  const calls = [];
  const stop = (label) => async () => {
    await new Promise((r) => setImmediate(r));
    calls.push(label);
  };

  const bot = new YurisChamber({ exit: (code) => calls.push(code) });
  try {
    assert.ok(bot.options.intents.has(GatewayIntentBits.GuildVoiceStates), 'GuildVoiceStates intent must be enabled');
    assert.ok(bot.music?.configured, 'MusicManager must be instantiated when LAVALINK_HOST is set');

    const rawSpy = mock.method(bot.music, 'sendRawData', () => {});
    bot.emit('raw', { t: 'VOICE_SERVER_UPDATE', d: { guild_id: '1' } });
    assert.equal(rawSpy.mock.callCount(), 1);

    bot.jobs.push({ stop: stop('cron') });
    bot.music.shutdown = stop('music');
    bot.destroy = stop('discord');
    bot.db = { close: stop('mongo') };

    await bot.shutdown('SIGTERM', 0);
    assert.deepEqual(calls, ['cron', 'music', 'discord', 'mongo', 0]);
  } finally {
    delete process.env.LAVALINK_HOST;
    delete process.env.LAVALINK_PASSWORD;
  }
});

test('djGuard enforces owner, ManageGuild, DJ role, alone in VC, track requester, unauthorized, and wrong VC rules', () => {
  process.env.OWNER_IDS = '900000000000000001';
  const vcId = '200000000000000001';
  const otherVcId = '200000000000000002';
  const djRoleId = '500000000000000001';

  const makeChannel = (humanCount) => {
    const list = [{ user: { bot: true } }];
    for (let i = 0; i < humanCount; i++) list.push({ user: { bot: false } });
    return {
      id: vcId,
      members: {
        filter: (fn) => {
          const matched = list.filter(fn);
          return { size: matched.length, length: matched.length };
        },
      },
    };
  };

  const makeMember = ({ id = '1', channelId = vcId, humanCount = 3, roles = [], perms = [] } = {}) => ({
    id,
    voice: {
      channelId,
      channel: channelId ? { ...makeChannel(humanCount), id: channelId } : null,
    },
    roles: { cache: new Set(roles) },
    permissions: { has: (bit) => perms.includes(bit) },
  });

  const activePlayer = {
    voiceChannelId: vcId,
    playing: true,
    connected: true,
    queue: { current: { requester: { id: '300000000000000001' } } },
  };
  const guildMusicConfig = { djRoleId };

  // 1. Owner in same VC -> allowed
  assert.equal(
    evaluateMusicAccess({
      userId: '900000000000000001',
      member: makeMember({ id: '900000000000000001' }),
      player: activePlayer,
      guildMusicConfig,
      action: 'stop',
    }).by,
    'owner',
  );

  // 2. ManageGuild in same VC -> allowed
  assert.equal(
    evaluateMusicAccess({
      userId: '100',
      member: makeMember({ id: '100', perms: [PermissionFlagsBits.ManageGuild] }),
      player: activePlayer,
      guildMusicConfig,
      action: 'stop',
    }).by,
    'permission',
  );

  // 3. DJ role in same VC -> allowed
  assert.equal(
    evaluateMusicAccess({
      userId: '101',
      member: makeMember({ id: '101', roles: [djRoleId] }),
      player: activePlayer,
      guildMusicConfig,
      action: 'loop',
    }).by,
    'dj_role',
  );

  // 4. Alone in VC with bot -> allowed
  assert.equal(
    evaluateMusicAccess({
      userId: '102',
      member: makeMember({ id: '102', humanCount: 1 }),
      player: activePlayer,
      guildMusicConfig,
      action: 'stop',
    }).by,
    'alone',
  );

  // 5. Track requester -> allowed for skip/pause, denied for stop
  assert.equal(
    evaluateMusicAccess({
      userId: '300000000000000001',
      member: makeMember({ id: '300000000000000001' }),
      player: activePlayer,
      guildMusicConfig,
      action: 'skip',
    }).by,
    'requester',
  );
  assert.equal(
    evaluateMusicAccess({
      userId: '300000000000000001',
      member: makeMember({ id: '300000000000000001' }),
      player: activePlayer,
      guildMusicConfig,
      action: 'pause',
    }).by,
    'requester',
  );
  assert.equal(
    evaluateMusicAccess({
      userId: '300000000000000001',
      member: makeMember({ id: '300000000000000001' }),
      player: activePlayer,
      guildMusicConfig,
      action: 'stop',
    }).code,
    'DJ_REQUIRED',
  );

  // 6. Unauthorized listener with others in VC -> denied
  assert.equal(
    evaluateMusicAccess({
      userId: '103',
      member: makeMember({ id: '103', humanCount: 4 }),
      player: activePlayer,
      guildMusicConfig,
      action: 'skip',
    }).code,
    'DJ_REQUIRED',
  );

  // 7. Wrong VC when bot is playing -> ALWAYS denied, even for owner or ManageGuild
  assert.equal(
    evaluateMusicAccess({
      userId: '900000000000000001',
      member: makeMember({ id: '900000000000000001', channelId: otherVcId }),
      player: activePlayer,
      guildMusicConfig,
      action: 'skip',
    }).code,
    'WRONG_VOICE_CHANNEL',
  );

  // 8. Not in VC -> denied for playback controls, allowed for read-only views
  assert.equal(
    evaluateMusicAccess({
      userId: '103',
      member: makeMember({ id: '103', channelId: null }),
      player: activePlayer,
      guildMusicConfig,
      action: 'play',
      requireDj: false,
    }).code,
    'NOT_IN_VOICE',
  );
  assert.equal(
    evaluateMusicAccess({
      userId: '103',
      member: makeMember({ id: '103', channelId: null }),
      player: activePlayer,
      guildMusicConfig,
      action: 'queue',
      requireVoiceChannel: false,
      requireDj: false,
    }).allowed,
    true,
  );

  delete process.env.OWNER_IDS;
});

test('musicState enforces 24/7 persistence, volume clamping, playlist caps, storage errors, and stale 10003 cleanup', async () => {
  const db = new MemoryStorage();
  const guildId = '111111111111111111';
  const vcId = '222222222222222222';
  const tcId = '333333333333333333';
  const userId = '444444444444444444';

  // Miss returns clean defaults
  const initial = await getGuildMusicConfig(db, guildId);
  assert.equal(initial.defaultVolume, DEFAULT_VOLUME);
  assert.equal(initial.stay247.enabled, false);
  assert.equal(initial.djRoleId, null);

  // Storage failure must throw, never return silent default
  const failingDb = {
    get: async () => { throw new Error('Mongo read failure'); },
    set: async () => { throw new Error('Mongo write failure'); },
  };
  await assert.rejects(() => getGuildMusicConfig(failingDb, guildId), /Mongo read failure/);

  // Update 24/7 + volume clamping
  const updated = await updateGuildMusicConfig(db, guildId, {
    defaultVolume: 250,
    autoplay: true,
    djRoleId: '555555555555555555',
    stay247: { enabled: true, voiceChannelId: vcId, textChannelId: tcId },
  });
  assert.equal(updated.defaultVolume, 100);
  assert.equal(updated.stay247.enabled, true);
  assert.equal(updated.stay247.voiceChannelId, vcId);

  const active247 = await getAllStay247Guilds(db);
  assert.equal(active247.length, 1);
  assert.equal(active247[0].guildId, guildId);

  // Stale 10003 Unknown Channel auto-disables 24/7 during restore247Guilds without crashing
  const fakeLavalink = createFakeLavalinkManager();
  fakeLavalink.useable = true;
  const fakeGuild = {
    id: guildId,
    channels: {
      cache: new Map(),
      fetch: mock.fn(async () => {
        const err = new Error('Unknown Channel');
        err.code = 10003;
        throw err;
      }),
    },
  };
  const client = {
    user: { id: '123456789012345678', username: 'Yuri' },
    guilds: { cache: new Map([[guildId, fakeGuild]]) },
    db,
  };
  const manager = new MusicManager(client, {
    nodes: [{ id: 'n1', host: 'localhost', port: 2333, authorization: 'pw', secure: false }],
    lavalinkFactory: () => fakeLavalink,
  });
  await manager.init();

  const summary = await manager.restore247Guilds();
  assert.equal(summary.disabled, 1);
  assert.equal(summary.restored, 0);
  const afterCleanup = await getGuildMusicConfig(db, guildId);
  assert.equal(afterCleanup.stay247.enabled, false);
  assert.equal(afterCleanup.stay247.voiceChannelId, null);

  // Playlist cap enforcement: max 10 playlists, max 100 tracks with minimal metadata
  const overLimitTracks = Array.from({ length: 120 }, (_, i) => ({
    info: {
      title: `Track ${i + 1}`,
      author: `Artist ${i + 1}`,
      uri: `https://example.com/${i + 1}`,
      identifier: `id-${i + 1}`,
      duration: 180000 + i,
    },
    extraHeavyBlob: 'should-not-be-stored',
  }));

  const first = await saveUserPlaylist(db, userId, 'Chill Mix', overLimitTracks);
  assert.equal(first.playlist.tracks.length, MAX_TRACKS_PER_PLAYLIST);
  assert.equal(first.truncatedCount, 20);
  assert.deepEqual(Object.keys(first.playlist.tracks[0]).sort(), ['author', 'durationMs', 'identifier', 'title', 'uri']);

  // Create remaining 9 playlists up to cap of 10
  for (let i = 2; i <= MAX_PLAYLISTS_PER_USER; i++) {
    await saveUserPlaylist(db, userId, `List ${i}`, [overLimitTracks[0]]);
  }

  // Updating an existing playlist at the cap succeeds
  const overwritten = await saveUserPlaylist(db, userId, 'chill mix', [overLimitTracks[1]]);
  assert.equal(overwritten.playlist.tracks.length, 1);

  // Creating an 11th playlist is rejected
  await assert.rejects(
    () => saveUserPlaylist(db, userId, 'List 11', [overLimitTracks[0]]),
    (err) => err.code === 'PLAYLIST_LIMIT_REACHED',
  );

  assert.equal(Object.keys(await getUserPlaylists(db, userId)).length, MAX_PLAYLISTS_PER_USER);
  assert.ok(await getUserPlaylist(db, userId, 'List 2'));
  assert.equal(await deleteUserPlaylist(db, userId, 'List 2'), true);
  assert.equal(await getUserPlaylist(db, userId, 'List 2'), null);

  // Disable helper
  await disableStay247(db, guildId);
  await manager.shutdown();
});

test('Filter presets, lyricsService cleaning/timeout/size-limit, control panel limits, VC status, and button routing', async () => {
  // 1. Filter presets & FilterManager application
  assert.deepEqual(FILTER_PRESET_KEYS, ['off', 'bassboost', 'nightcore', 'vaporwave', 'karaoke', '8d', 'lowpass']);
  assert.ok(Array.isArray(FILTER_PRESETS.bassboost.payload.equalizer));
  assert.equal(FILTER_PRESETS.nightcore.payload.timescale.speed, 1.25);
  assert.equal(FILTER_PRESETS['8d'].payload.rotation.rotationHz, 0.2);
  assert.equal(FILTER_PRESETS.lowpass.payload.lowPass.smoothing, 20);

  const dataStore = new Map();
  const mockPlayer = {
    guildId: '1',
    voiceChannelId: '2',
    textChannelId: '3',
    volume: 60,
    repeatMode: 'off',
    paused: false,
    playing: true,
    position: 45_000,
    queue: {
      current: {
        info: {
          title: 'Test Song (Official Music Video)',
          author: 'Demo Artist - Topic',
          duration: 210_000,
          uri: 'https://example.com/watch?v=1',
          artworkUrl: 'https://example.com/art.png',
          isStream: false,
        },
        requester: { id: '777' },
      },
      tracks: [],
      previous: [],
    },
    getData: (k) => dataStore.get(k),
    setData: (k, v) => { dataStore.set(k, v); },
    filterManager: {
      filters: {},
      equalizerBands: [],
      resetFilters: mock.fn(async () => {}),
      setEQ: mock.fn(async () => {}),
      toggleNightcore: mock.fn(async () => {}),
      toggleVaporwave: mock.fn(async () => {}),
      toggleKaraoke: mock.fn(async () => {}),
      toggleRotation: mock.fn(async () => {}),
      toggleLowPass: mock.fn(async () => {}),
    },
  };

  for (const presetId of FILTER_PRESET_KEYS) {
    await applyFilterPreset(mockPlayer, presetId);
    assert.equal(getActiveFilter(mockPlayer), presetId);
  }
  assert.equal(mockPlayer.filterManager.resetFilters.mock.callCount(), FILTER_PRESET_KEYS.length);
  assert.equal(mockPlayer.filterManager.setEQ.mock.callCount(), 1);
  assert.equal(mockPlayer.filterManager.toggleNightcore.mock.callCount(), 1);
  assert.equal(mockPlayer.filterManager.toggleVaporwave.mock.callCount(), 1);
  assert.equal(mockPlayer.filterManager.toggleKaraoke.mock.callCount(), 1);
  assert.equal(mockPlayer.filterManager.toggleRotation.mock.callCount(), 1);
  assert.equal(mockPlayer.filterManager.toggleLowPass.mock.callCount(), 1);

  // 2. Seek time parser
  assert.equal(parseSeekTime('90'), 90_000);
  assert.equal(parseSeekTime('1:30'), 90_000);
  assert.equal(parseSeekTime('1:02:03'), 3_723_000);
  assert.equal(parseSeekTime('1:75'), null);
  assert.equal(parseSeekTime('abc'), null);

  // 3. Lyrics title cleaning, pagination, /get -> /search fallback, timeout, and 64KB byte cap
  assert.equal(cleanTrackTitle('Rick Astley - Never Gonna Give You Up (Official Music Video) [4K]'), 'Rick Astley - Never Gonna Give You Up');
  assert.equal(cleanTrackAuthor('Rick Astley - Topic'), 'Rick Astley');
  assert.deepEqual(
    parseArtistAndTitle('Aimer - Zankyosanka (Official Video) [Lyrics]', 'AimerVEVO'),
    { artist: 'Aimer', title: 'Zankyosanka' },
  );
  assert.equal(paginateLyrics(`${'Line of lyrics\n'.repeat(400)}`, 500).every((p) => p.length <= 500), true);

  // /api/get 404 -> falls back to /api/search
  const requestedUrls = [];
  const lyricsSuccess = await fetchLyrics({
    title: 'Never Gonna Give You Up (Official Video)',
    author: 'Rick Astley - Topic',
    fetchImpl: async (url) => {
      requestedUrls.push(String(url));
      if (String(url).includes('/api/get')) {
        return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify([
          { trackName: 'Never Gonna Give You Up', artistName: 'Rick Astley', plainLyrics: 'We are no strangers to love' },
        ]),
      };
    },
  });
  assert.equal(lyricsSuccess.found, true);
  assert.equal(requestedUrls.length, 2);
  assert.match(requestedUrls[0], /\/api\/get\?/);
  assert.match(requestedUrls[1], /\/api\/search\?/);

  // Timeout enforcement
  await assert.rejects(
    () => fetchLyrics({
      query: 'slow track',
      timeoutMs: 20,
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    }),
    (err) => err.code === 'LYRICS_TIMEOUT',
  );

  // 64 KB byte limit enforcement
  const hugePayload = JSON.stringify([{ trackName: 'Huge', artistName: 'X', plainLyrics: 'A'.repeat(LYRICS_MAX_BYTES + 1024) }]);
  await assert.rejects(
    () => fetchLyrics({
      query: 'huge track',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => hugePayload,
      }),
    }),
    (err) => err.code === 'LYRICS_RESPONSE_TOO_LARGE',
  );

  // 4. Control panel component validation, button customIds, queue V2 card, and VC status
  const panelPayload = buildControlPanelPayload(mockPlayer, { autoplay: true, stay247: { enabled: true } });
  assert.ok(panelPayload.flags & MessageFlags.IsComponentsV2);
  validateMusicComponents(panelPayload.components);
  const allButtons = extractV2InteractiveComponents(panelPayload);
  assert.equal(allButtons.length, 11);
  for (const btn of allButtons) {
    assert.ok(btn.custom_id.length > 0 && btn.custom_id.length <= 100);
    assert.ok(btn.label.length > 0 && btn.label.length <= 45);
  }
  assert.deepEqual(
    allButtons.map((b) => b.custom_id),
    [
      MUSIC_BUTTON_IDS.PREV,
      MUSIC_BUTTON_IDS.TOGGLE,
      MUSIC_BUTTON_IDS.SKIP,
      MUSIC_BUTTON_IDS.STOP,
      MUSIC_BUTTON_IDS.LOOP,
      MUSIC_BUTTON_IDS.SHUFFLE,
      MUSIC_BUTTON_IDS.AUTOPLAY,
      MUSIC_BUTTON_IDS.LYRICS,
      MUSIC_BUTTON_IDS.QUEUE,
      MUSIC_BUTTON_IDS.VOL_DOWN,
      MUSIC_BUTTON_IDS.VOL_UP,
    ],
  );

  const queuePayload = buildQueuePayload(mockPlayer, 1);
  assert.ok(queuePayload.flags & MessageFlags.IsComponentsV2);
  assert.match(extractV2Text(queuePayload), /Music Queue/);

  // Panel tracker deletes previous panel when replacing
  const deletedIds = [];
  const messages = new Map();
  let seq = 0;
  const fakeTextChannel = {
    send: mock.fn(async () => {
      const id = `msg-${++seq}`;
      const msg = {
        id,
        delete: mock.fn(async () => { deletedIds.push(id); }),
        edit: mock.fn(async () => msg),
      };
      messages.set(id, msg);
      return msg;
    }),
    messages: { fetch: async (id) => messages.get(id) ?? null },
  };
  const fakeRestClient = {
    channels: { cache: new Map([['3', fakeTextChannel]]) },
    rest: { put: mock.fn(async () => {}) },
  };
  const tracker = new ControlPanelTracker();
  await tracker.sendOrReplace(fakeRestClient, mockPlayer);
  await tracker.sendOrReplace(fakeRestClient, mockPlayer);
  assert.deepEqual(deletedIds, ['msg-1']);

  assert.equal(await updateVoiceChannelStatus(fakeRestClient, '2', 'Playing: Test Song'), true);
  assert.equal(fakeRestClient.rest.put.mock.calls[0].arguments[0], '/channels/2/voice-status');
  assert.equal(await clearVoiceChannelStatus(fakeRestClient, '2'), true);

  assert.equal(fakeRestClient.rest.put.mock.calls[1].arguments[1].body.status, null);

  // Silent failure on missing permission
  const failingRestClient = { rest: { put: mock.fn(async () => { throw new Error('Missing Permissions'); }) } };
  assert.equal(await updateVoiceChannelStatus(failingRestClient, '2', 'Playing: Test'), false);

  // 5. Button loader registration & djGuard enforcement + deferUpdate routing
  const buttonClient = {
    buttons: new Map(),
    selectMenus: new Map(),
    modals: new Map(),
    db: new MemoryStorage(),
  };
  await loadInteractions(buttonClient);
  for (const id of Object.values(MUSIC_BUTTON_IDS)) {
    assert.ok(buttonClient.buttons.has(id), `Button handler ${id} must be registered`);
  }

  // Test unauthorized button click returns ephemeral error without deferUpdate
  const fakeLavalink = createFakeLavalinkManager();
  fakeLavalink.useable = true;
  const musicMgr = new MusicManager(buttonClient, {
    nodes: [{ id: 'n1', host: 'localhost', port: 2333, authorization: 'pw', secure: false }],
    lavalinkFactory: () => fakeLavalink,
  });
  await musicMgr.init();
  buttonClient.music = musicMgr;
  const active = await musicMgr.getOrCreatePlayer({ guildId: 'g1', voiceChannelId: 'vc1', textChannelId: 'tc1' });
  active.playing = true;
  active.queue.current = { info: { title: 'Song' }, requester: { id: 'owner-user' } };

  const deniedInteraction = {
    client: buttonClient,
    guildId: 'g1',
    user: { id: 'random-user' },
    member: {
      id: 'random-user',
      voice: { channelId: 'vc2', channel: { id: 'vc2', members: { filter: () => ({ size: 2 }) } } },
      roles: { cache: new Set() },
      permissions: { has: () => false },
    },
    reply: mock.fn(async () => {}),
    deferUpdate: mock.fn(async () => {}),
  };
  await buttonClient.buttons.get(MUSIC_BUTTON_IDS.TOGGLE).execute(deniedInteraction, buttonClient, []);
  assert.equal(deniedInteraction.reply.mock.callCount(), 1);
  assert.equal(deniedInteraction.reply.mock.calls[0].arguments[0].flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
  assert.equal(deniedInteraction.deferUpdate.mock.callCount(), 0);

  // Test authorized button click calls deferUpdate and toggles pause
  const allowedInteraction = {
    client: buttonClient,
    guildId: 'g1',
    user: { id: 'owner-user' },
    member: {
      id: 'owner-user',
      voice: { channelId: 'vc1', channel: { id: 'vc1', members: { filter: () => ({ size: 1 }) } } },
      roles: { cache: new Set() },
      permissions: { has: () => false },
    },
    reply: mock.fn(async () => {}),
    deferUpdate: mock.fn(async () => {}),
    followUp: mock.fn(async () => {}),
  };
  await buttonClient.buttons.get(MUSIC_BUTTON_IDS.TOGGLE).execute(allowedInteraction, buttonClient, []);
  assert.equal(allowedInteraction.deferUpdate.mock.callCount(), 1);
  assert.equal(active.pause.mock.callCount(), 1);

  await musicMgr.shutdown();
});

const flush = () => new Promise(resolve => setImmediate(resolve));

function makeInteraction(client, overrides = {}) {
  const responses = [];
  return {
    client, guildId: 'guild', id: 'interaction', user: { id: 'listener' },
    options: { data: [] }, responses,
    isChatInputCommand: () => false, isAutocomplete: () => false, isButton: () => false,
    async deferReply(payload) { responses.push(['defer', payload]); this.deferred = true; },
    async deferUpdate() { responses.push(['update']); this.deferred = true; },
    async editReply(payload) { responses.push(['edit', payload]); this.replied = true; },
    async reply(payload) { responses.push(['reply', payload]); this.replied = true; },
    async followUp(payload) { responses.push(['follow', payload]); },
    async respond(choices) { responses.push(choices); this.responded = true; },
    ...overrides,
  };
}

test('interactionCreate dispatches /play autocomplete once on success, error, timeout and expired response', async () => {
  const client = { music: { useable: true, getHealthyNodes: () => [{ search: offline }] } };
  await loadCommands(client);
  const run = async (searchWithFallback, overrides) => {
    client.music.searchWithFallback = searchWithFallback;
    const interaction = makeInteraction(client, {
      commandName: 'play', isAutocomplete: () => true, options: { getFocused: () => 'demo' }, ...overrides,
    });
    await interactionCreate.execute(interaction, client);
    return interaction.responses;
  };
  const results = { tracks: Array(30).fill({ info: { title: 'a'.repeat(500), author: 'b'.repeat(500) } }) };
  const [choices] = await run(async () => results);
  assert.equal(choices.length, 8);
  assert.ok(choices.every(c => c.name.length <= 100 && c.value.length <= 100));
  assert.deepEqual(await run(async () => { throw new Error('offline'); }), [[]]);
  let resolve;
  const late = new Promise(done => { resolve = done; });
  const search = mock.fn(() => late);
  const responses = await run(search, { createdTimestamp: Date.now() - 1900 });
  assert.equal(search.mock.callCount(), 1);
  resolve(results);
  await flush();
  assert.deepEqual(responses, [[]]);
  const expired = mock.fn(async () => { throw new Error('expired'); });
  await run(async () => results, { respond: expired });
  assert.equal(expired.mock.callCount(), 1);
});

test('all 19 slash commands and eleven actual panel IDs return one private response without Lavalink', async () => {
  const client = { buttons: new Map(), selectMenus: new Map(), modals: new Map() };
  await loadCommands(client);
  await loadInteractions(client);
  const commands = client.commands.filter(c => c.category === 'Music');
  assert.equal(commands.size, 19);
  const ids = buildControlPanelButtons(null).flatMap(row => row.toJSON().components.map(c => c.custom_id));
  for (const music of [null, { configured: true, useable: false }]) {
    client.music = music;
    for (const name of [...commands.keys(), ...ids]) {
      const button = ids.includes(name);
      const interaction = makeInteraction(client, {
        memberPermissions: new Set([PermissionFlagsBits.Administrator]),
        commandName: button ? undefined : name,
        customId: button ? name + (name === MUSIC_BUTTON_IDS.QUEUE ? ':2' : '') : undefined,
        isChatInputCommand: () => !button, isButton: () => button,
      });
      await interactionCreate.execute(interaction, client);
      assert.equal(interaction.responses.length, 1, name);
      const [method, payload] = interaction.responses[0];
      assert.equal(method, 'reply');
      assert.equal(payload.flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
      assert.match(extractV2Text(payload), /not configured|offline/);
    }
  }

  const player = { queue: { tracks: Array(12).fill({ info: {} }), current: { info: {} } }, voiceChannelId: 'voice' };
  client.music = { configured: true, useable: true, getPlayer: () => player };
  const queue = makeInteraction(client, { isButton: () => true, customId: MUSIC_BUTTON_IDS.QUEUE + ':2' });
  await interactionCreate.execute(queue, client);
  assert.equal(queue.responses[0][1].flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
  assert.match(extractV2Text(queue.responses[0][1]), /Page 2 of 2/);
  const button = makeInteraction(client, {
    isButton: () => true, customId: MUSIC_BUTTON_IDS.TOGGLE, member: { voice: { channelId: 'voice' } },
  });
  client.db = { get: offline, set: offline };
  await interactionCreate.execute(button, client);
  assert.deepEqual(button.responses.map(([method]) => method), ['update', 'follow']);
  assert.equal(button.responses[1][1].flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
});

test('every Music command defers before storage or network and edits exactly once on error', async t => {
  t.mock.method(logger, 'error', () => {});
  const client = { cooldowns: new Map(), music: { configured: true, useable: true, getPlayer: () => null } };
  const commands = await loadCommands(client);
  for (const [name, cmd] of commands) {
    if (cmd.category !== 'Music') continue;
    const interaction = makeInteraction(client, {
      memberPermissions: new Set([PermissionFlagsBits.Administrator]),
      commandName: name, isChatInputCommand: () => true,
      options: {
        data: [], getSubcommand: () => name === 'dj' ? 'view' : 'list',
        getString: () => '', getBoolean: () => null,
      },
    });
    client.db = { get: async () => { throw new Error('Storage unavailable'); }, set: offline };
    await interactionCreate.execute(interaction, client);
    assert.deepEqual(interaction.responses.map(([method]) => method), ['defer', 'edit'], name);
    if (['dj', 'playlist', 'pause', 'resume'].includes(name)) {
      assert.equal(interaction.responses[0][1].flags, MessageFlags.Ephemeral);
    }
  }
});

test('help shows Music and all registered commands within Discord component and embed limits', async () => {
  const client = {};
  const commands = await loadCommands(client);
  assert.equal(commands.size, 69);
  client.application = { commands: { fetch: async () => [...commands.keys()].map(name => ({ name, id: '9'.repeat(20) })) } };
  const menu = await createInitialHelpMenu(client);
  assert.ok(menu.flags & MessageFlags.IsComponentsV2);
  const selectMenu = extractV2InteractiveComponents(menu).find(c => c.type === ComponentType.StringSelect);
  const options = selectMenu.options;
  assert.ok(options.length <= 25 && options.some(o => o.label === '🎵 Music' && o.value === 'Music'));
  validateMusicComponents(menu.components);
  const read = payload => {
    assert.ok(payload.flags & MessageFlags.IsComponentsV2);
    validateMusicComponents(payload.components);
    assert.ok(countV2Components(payload.components) <= 40);
    assert.ok(countV2TextChars(payload.components) <= 4000);
    return extractV2Text(payload);
  };
  const interaction = { memberPermissions: new Set([PermissionFlagsBits.Administrator]) };
  const category = makeInteraction(client, { ...interaction, values: ['Music'] });
  await helpCategorySelectMenu.execute(category, client);
  const music = read(category.responses[1][1]);
  const all = [];
  let page = 1;
  while (true) {
    const payload = await createAllCommandsMenu(page, client, { interaction });
    all.push(read(payload));
    if (page++ === payload.totalPages) break;
  }
  assert.equal((await createAllCommandsMenu(999, client, { interaction })).currentPage, all.length);
  for (const [name, command] of commands) {
    const mention = new RegExp('</' + name + '[ :]');
    assert.match(all.join('\n'), mention);
    if (command.category === 'Music') assert.match(music, mention);
  }
});

async function voiceFixture() {
  const guild = { id: 'guild', channels: { cache: new Map() }, voiceStates: { cache: new Map() } };
  const client = { user: { id: 'bot' }, db: new MemoryStorage(), guilds: { cache: new Map([[guild.id, guild]]) } };
  const channel = { id: 'voice', guild, client };
  guild.channels.cache.set(channel.id, channel);
  const ll = createFakeLavalinkManager();
  ll.useable = true;
  const music = client.music = new MusicManager(client, { nodes: [{}], lavalinkFactory: () => ll });
  await music.init();
  const player = await music.getOrCreatePlayer({ guildId: guild.id, voiceChannelId: channel.id, textChannelId: 'text' });
  player.playing = true;
  player.queue.current = { info: { title: 'Demo' } };
  const move = async (id, from, to) => {
    const state = { id, guild, channelId: to, member: { user: { bot: id === 'bot' } } };
    guild.voiceStates.cache.set(id, state);
    await voiceStateUpdate.execute({ ...state, channelId: from }, state, client);
  };
  return { client, music, player, ll, move, channel };
}

test('voiceStateUpdate counts real listeners, cancels on rejoin and disconnects exactly three minutes after last leave', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { music, ll, move, player, channel } = await voiceFixture();
  await move('first', null, 'voice');
  await move('second', null, 'voice');
  await move('first', 'voice', null);
  assert.equal(music.idleTimers.size, 0);
  await move('second', 'voice', 'other');
  assert.equal(music.idleTimers.size, 1);
  t.mock.timers.tick(100000);
  await move('first', null, 'voice');
  assert.equal(music.idleTimers.size, 0);
  t.mock.timers.tick(180000);
  assert.equal(player.destroy.mock.callCount(), 0);
  await move('first', 'voice', null);
  t.mock.timers.tick(90000);
  ll.emit('trackStart', player, player.queue.current);
  await flush();
  t.mock.timers.tick(89999);
  await flush();
  assert.equal(player.destroy.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(player.destroy.mock.callCount(), 1);
  assert.equal(music.idleTimers.size, 0);

  const other = { ...channel, id: 'other' };
  assert.equal(evaluateMusicAccess({
    userId: 'second', member: { voice: { channel: other } }, player,
    action: '247', requireVoiceChannel: false,
  }).code, 'DJ_REQUIRED');
});

test('24/7 suppresses empty-channel timeout, but a bot kick still retires the panel and player exactly once', async () => {
  const { client, music, ll, move, player } = await voiceFixture();
  await updateGuildMusicConfig(client.db, 'guild', { stay247: { enabled: true } });
  await move('first', 'voice', null);
  assert.equal(music.idleTimers.size, 0);
  await disableStay247(client.db, 'guild');
  await move('first', 'voice', null);
  assert.equal(music.idleTimers.size, 1);
  music.panels.set('guild', 'text', 'panel');
  await move('bot', 'voice', null);
  ll.emit('playerDisconnect', player, 'voice');
  assert.equal(player.destroy.mock.callCount(), 1);
  assert.deepEqual(player.destroy.mock.calls[0].arguments, ['Disconnected', false]);
  assert.equal(music.getPlayer('guild'), null);
  assert.equal(music.idleTimers.size, 0);
  assert.equal(music.panels.panels.size, 0);
});

test('late panel send cannot resurrect a destroyed player or remove a replacement panel', async () => {
  const { client, music, player } = await voiceFixture();
  let finish;
  client.channels = { cache: new Map([['text', { send: () => new Promise(resolve => { finish = resolve; }) }]]) };
  const sending = music.panels.sendOrReplace(client, player);
  await flush();
  await player.destroy();
  assert.equal(music.panels.pending.size, 0);
  const stale = { id: 'late', delete: mock.fn(async () => {}) };
  finish(stale);
  await sending;
  assert.equal(stale.delete.mock.callCount(), 1);
  assert.equal(music.panels.get('guild'), null);
  music.panels.set('guild', 'text', 'old');
  const refreshing = music.panels.refresh(client, player);
  music.panels.set('guild', 'text', 'new');
  await refreshing;
  assert.equal(music.panels.get('guild').messageId, 'new');
});

test('ready loader and app initialize once, both Lavalink event emitters handle errors and offline shutdown is safe', async t => {
  t.mock.method(logger, 'error', () => {});
  process.env.LAVALINK_HOST = 'offline.test';
  process.env.LAVALINK_PASSWORD = 'offline';
  const bot = new YurisChamber();
  delete process.env.LAVALINK_HOST;
  delete process.env.LAVALINK_PASSWORD;
  const ll = createFakeLavalinkManager();
  ll.nodeManager.disconnectAll = offline;
  bot.music.lavalinkFactory = () => ll;
  bot.user = { id: 'bot', username: 'Demo', setPresence: mock.fn() };
  bot.db = new MemoryStorage();
  await loadEvents(bot);
  assert.equal(bot.listenerCount(Events.VoiceStateUpdate), 1);
  bot.emit(Events.ClientReady, bot);
  bot.emit(Events.ClientReady, bot);
  await bot.music.init();
  await flush();
  assert.equal(ll.init.mock.callCount(), 1);
  assert.equal(bot.user.setPresence.mock.callCount(), 1);
  assert.doesNotThrow(() => ll.emit('error', new Error('manager failure')));
  const node = { id: 'down', connected: false, reconnect: mock.fn() };
  assert.doesNotThrow(() => ll.nodeManager.emit('error', node, new Error('refused')));
  ll.nodeManager.emit('disconnect', node, { code: 1006 });
  assert.equal(bot.music.reconnectTimers.size, 0);
  ll.nodeManager.emit('destroy', node, 'NodeReconnectFail');
  assert.equal(bot.music.reconnectTimers.size, 1);
  await bot.music.shutdown();
  assert.equal(bot.music.reconnectTimers.size, 0);
  await bot.destroy();
});

test('real 2.11.3 manager migrates only to ready sessions, handles failed filter restore, clears EQ and cleans up on failed remote destroy', async () => {
  const nodes = parseLavalinkNodes({ LAVALINK_NODES: JSON.stringify(['main', 'starting', 'ready'].map(id =>
    ({ id, host: id + '.test', authorization: 'offline', secure: true }))) });
  assert.equal(nodes[0].port, 443);
  assert.throws(() => parseLavalinkNodes({ LAVALINK_NODES: JSON.stringify([{ ...nodes[0], retryAmount: 0 }]) }));
  const music = new MusicManager({ user: { id: 'bot' } }, { nodes });
  const ll = music.lavalink = music.createLavalinkInstance({ id: 'bot', username: 'Demo' });
  music.attachListeners();
  const [main, starting, ready] = ll.nodeManager.nodes.values();
  for (const node of [main, starting, ready]) {
    Object.defineProperty(node, 'connected', { value: true, writable: true });
    node.info = { version: '4.2.1', sourceManagers: ['soundcloud'], filters: ['equalizer'], plugins: [] };
    node.request = offline;
  }
  assert.ok(music.getNodeDiagnostics().every(node => node.daveReady));
  assert.equal(music.useable, false);
  main.sessionId = 'main-session';
  assert.equal(music.useable, true);
  const player = await music.getOrCreatePlayer({ guildId: 'guild', voiceChannelId: 'voice' });
  player.voice = { token: 'token', sessionId: 'voice-session', endpoint: 'endpoint', channelId: 'voice' };
  const changes = mock.method(player, 'changeNode');
  main.connected = false;
  ready.updatePlayer = mock.fn(async data => {
    if (data.playerOptions.filters) throw new Error('filter failure');
  });
  ll.nodeManager.emit('disconnect', main, { code: 1006 });
  await flush();
  assert.equal(changes.mock.callCount(), 0);
  ll.nodeManager.emit('raw', ready, { op: 'ready' });
  ready.sessionId = 'backup-session';
  await flush();
  assert.equal(ll.options.autoMove, false);
  assert.equal(changes.mock.callCount(), 1);
  assert.equal(player.node, ready);
  assert.equal(ready.updatePlayer.mock.callCount(), 2);
  ready.updatePlayer = mock.fn(async () => {});
  await applyFilterPreset(player, 'bassboost');
  assert.ok(player.filterManager.equalizerBands.some(band => band.gain));
  await applyFilterPreset(player, 'off');
  assert.ok(player.filterManager.equalizerBands.every(band => band.gain === 0));

  ready.request = mock.fn(async () => ({ loadType: 'empty', data: {} }));
  await music.searchWithFallback(player, 'https://soundcloud.com/demo/track', {});
  assert.equal(ready.request.mock.callCount(), 1);
  music.scheduleIdleDisconnect('guild');
  music.panels.set('guild', 'text', 'panel');
  ready.destroyPlayer = async () => { throw new Error('remote unavailable'); };
  await assert.rejects(player.destroy(), /remote unavailable/);
  assert.equal(music.panels.panels.size, 0);
  assert.equal(music.idleTimers.size, 0);
  assert.equal(music.getPlayer('guild'), null);
});

test('search fallback covers empty and thrown loads, autoplay rejects matching IDs, URIs, recordings and late results', async () => {
  const { music, player } = await voiceFixture();
  const last = { encoded: 'same', info: { title: 'Demo', uri: 'same-uri', identifier: 'old', isrc: 'same-isrc' } };
  const next = { info: { identifier: 'new' } };
  player.setData('autoplay', true);
  player.queue.current = null;
  player.search = mock.fn(async ({ source }) => {
    if (source === 'ytsearch') return { loadType: 'empty', tracks: [] };
    if (source === 'ytmsearch') throw new Error('load failed');
    return { loadType: 'search', tracks: [
      last, { encoded: 'same', info: { identifier: 'a' } }, { info: { identifier: 'b', uri: 'same-uri' } },
      { info: { identifier: 'c', isrc: 'same-isrc' } }, next,
    ] };
  });
  assert.equal((await music.searchWithFallback(player, 'ytmsearch:demo')).fallbackUsed, 'scsearch');
  await music.handleAutoplay(player, last);
  assert.deepEqual(player.queue.tracks, [next]);
  assert.deepEqual(player.search.mock.calls.map(c => c.arguments[0].source), ['ytmsearch', 'scsearch', 'ytsearch', 'scsearch']);
  player.queue.tracks = [];
  player.search = async () => {
    player.setData('autoplay', false);
    return { loadType: 'search', tracks: [next] };
  };
  await music.handleAutoplay(player, last);
  assert.equal(player.queue.tracks.length, 0);
  player.search = offline;
  assert.equal((await music.searchWithFallback(player, 'query')).loadType, 'error');
  assert.equal((await music.searchWithFallback(player, 'https://example.com')).loadType, 'error');
});

test('concurrent queue submissions start once, reject cross-channel playback and discard stale searches', async () => {
  const { music, player } = await voiceFixture();
  player.playing = false;
  player.queue.current = null;
  const results = await Promise.all([music.enqueue(player, 'first'), music.enqueue(player, 'next')]);
  assert.deepEqual(results, [true, false]);
  assert.equal(player.play.mock.callCount(), 1);
  assert.deepEqual(player.queue.tracks, ['first', 'next']);
  await assert.rejects(music.getOrCreatePlayer({ guildId: 'guild', voiceChannelId: 'other' }), /channel changed/);
  await player.destroy();
  await assert.rejects(music.enqueue(player, 'late'), /ended/);
});

test('oversized metadata and queue pages serialize safely, lyrics preserve long lines and clamp page requests', async t => {
  const { client, player, music } = await voiceFixture();
  const huge = 'x'.repeat(9000);
  player.queue.current = { info: { title: huge, author: huge, uri: 'https://' + huge, artworkUrl: 'https://[' }, requester: huge };
  const payload = buildControlPanelPayload(player);
  const json = payload.components[0].toJSON();
  assert.ok(payload.flags & MessageFlags.IsComponentsV2);
  assert.ok(countV2TextChars(payload.components) <= 4000);
  assert.ok(countV2Components(payload.components) <= 40);
  assert.equal(json.components.some(c => c.type === ComponentType.Section), false);
  player.queue.tracks = Array(1200).fill(player.queue.current);
  const queuePayload = buildQueuePayload(player, 500, 500);
  assert.equal(queuePayload.page, 100);
  assert.equal(queuePayload.totalPages, 100);
  assert.ok(countV2TextChars(queuePayload.components) <= 4000);
  assert.ok(countV2Components(queuePayload.components) <= 40);
  assert.equal(paginateLyrics(huge, 8000).join(''), huge);
  await loadCommands(client);
  const lyrics = makeInteraction(client, { commandName: 'lyrics', options: { getString: () => 'demo', getInteger: () => 99 } });
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(lyrics.deferred, true);
    return Response.json([{ trackName: 'Demo', plainLyrics: huge }]);
  });
  await client.commands.get('lyrics').execute(lyrics);
  assert.equal(lyrics.responses[1][1].embeds[0].toJSON().footer.text, 'Page 3 of 3');

  player.queue.current = null;
  music.searchWithFallback = async () => ({ loadType: 'error', exception: { message: huge } });
  const play = makeInteraction(client, {
    commandName: 'play', member: { voice: { channelId: 'voice' } }, options: { getString: () => 'demo' },
  });
  await client.commands.get('play').execute(play);
  assert.ok(extractV2Text(play.responses[1][1]).length <= 2000);
  assert.match(extractV2Text(play.responses[1][1]), /No playable tracks/);
  assert.equal(music.idleTimers.size, 1);
  await music.shutdown();
});

test('owner reconnect restores a removed node without destroying players or racing native retries', async () => {
  const ll = createFakeLavalinkManager();
  const nodes = [{ id: 'missing' }, { id: 'retrying' }];
  const music = new MusicManager({ user: { id: 'bot' } }, { nodes, lavalinkFactory: () => ll });
  await music.init();
  const connect = mock.fn();
  ll.nodeManager.nodes.set('retrying', { isNodeReconnecting: true, connect: offline });
  ll.nodeManager.createNode = config => ({ ...config, connect });
  const result = await music.reconnectNodes();
  assert.equal(result.reconnected, 1);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(ll.nodeManager.reconnectAll.mock.callCount(), 0);
});

test('slow saved playlists stop before the interaction expires and report partial progress', async t => {
  const { client, player, music } = await voiceFixture();
  await loadCommands(client);
  const track = { info: { title: 'Demo', author: 'Artist' } };
  await saveUserPlaylist(client.db, 'listener', 'list', [track, track]);
  const interaction = makeInteraction(client, {
    commandName: 'playlist', member: { voice: { channelId: 'voice' } }, createdTimestamp: Date.now(),
    options: { getSubcommand: () => 'load', getString: () => 'list' },
  });
  t.mock.method(music, 'searchWithFallback', async () => {
    t.mock.method(Date, 'now', () => interaction.createdTimestamp + 14 * 60 * 1000);
    return { tracks: [track] };
  });
  await client.commands.get('playlist').execute(interaction);
  assert.match(interaction.responses[1][1].content, /1\/2/);
  assert.equal(player.queue.tracks.length, 1);
});

test('a re-opened socket cannot reuse a stale session and only fresh sessions restart stranded playback', async () => {
  const { music, player, ll } = await voiceFixture();
  const node = player.node;
  node.reconnect = mock.fn();
  player.voice = { token: 'offline' };
  player.queue.current.info = { duration: 120000, isSeekable: true };
  player.filterManager = { applyPlayerFilters: mock.fn(async () => {}) };
  player.position = 42000;
  for (const resumed of [false, true]) {
    node.connected = false;
    ll.nodeManager.emit('disconnect', node, { code: 1006 });
    node.connected = true;
    ll.nodeManager.emit('connect', node);
    assert.equal(music.useable, false);
    ll.nodeManager.emit('raw', node, { op: 'ready', resumed });
    node.sessionId = 'fresh';
    await flush();
    await music.enqueueTasks.get(player);
    assert.equal(music.useable, true);
    assert.equal(player.play.mock.callCount(), 1);
    assert.equal(player.play.mock.calls[0].arguments[0].position, 42000);
  }
  await music.shutdown();
});
