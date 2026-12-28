import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Client,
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
  buildQueueEmbed,
  clearVoiceChannelStatus,
  updateVoiceChannelStatus,
  validateMusicComponents,
} from '../src/music/controlPanel.js';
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
      connect: mock.fn(async () => { player.connected = true; return player; }),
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
  assert.ok(musicFiles.length >= 17, `Expected >= 17 Music commands, found ${musicFiles.length}`);

  const client = {};
  const commands = await loadCommands(client);
  const expectedNames = [
    'play', 'pause', 'resume', 'skip', 'stop', 'queue', 'nowplaying',
    'seek', 'volume', 'loop', 'shuffle', 'autoplay', 'filter', 'lyrics',
    '247', 'dj', 'playlist',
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
      action: 'volume',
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

  // 4. Control panel component validation, button customIds, queue embed, and VC status
  const panelPayload = buildControlPanelPayload(mockPlayer, { autoplay: true, stay247: { enabled: true } });
  validateMusicComponents(panelPayload.components);
  const allButtons = panelPayload.components.flatMap((row) => row.toJSON().components);
  assert.equal(allButtons.length, 9);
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
    ],
  );

  const { embed: queueEmbed } = buildQueueEmbed(mockPlayer, 1);
  assert.ok(queueEmbed.toJSON().title);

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
  assert.equal(deniedInteraction.reply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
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
