import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import {
  Collection,
  MessageFlags,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from 'discord.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { updateGuildConfig } from '../src/services/config/guildConfig.js';
import { calculateTotalXp } from '../src/services/leveling/leveling.js';
import { getUserLevelKey } from '../src/utils/database/keys.js';
import { addXp } from '../src/services/leveling/xpSystem.js';
import {
  reconcileLevelRoles,
  resolveTargetLevelRole,
} from '../src/services/leveling/levelRoleSyncService.js';
import setlevelCommand from '../src/commands/Core/setlevel.js';
import synclevelsCommand from '../src/commands/Core/synclevels.js';
import playCommand from '../src/commands/Music/play.js';
import command247 from '../src/commands/Music/247.js';
import { MusicManager, parseLavalinkNodes } from '../src/music/musicManager.js';
import {
  buildControlPanelPayload,
  buildNowPlayingPayload,
} from '../src/music/controlPanel.js';
import { updateGuildMusicConfig } from '../src/music/musicState.js';
import { extractV2Text, validateV2Components } from '../src/utils/componentsV2.js';
import { logger } from '../src/utils/logger.js';

Object.assign(process.env, { LOG_TO_FILE: '0', LOG_LEVEL: 'error', NODE_ENV: 'test' });
const perms = (...bits) => new PermissionsBitField(bits);

function makeLevelGuildFixture() {
  const db = new MemoryStorage();
  const roles = new Collection();
  const addRole = (id, name, position, extra = {}) => {
    const r = { id, name, position, managed: false, ...extra };
    roles.set(id, r);
    return r;
  };

  addRole('guild-lvl', '@everyone', 0);
  const unrelated = addRole('role-verified', 'Verified', 1);
  const r5 = addRole('role-lvl5', 'Level 5', 2);
  const r15 = addRole('role-lvl15', 'Level 15', 3);
  const r30 = addRole('role-lvl30', 'Level 30', 4);
  const r50 = addRole('role-lvl50', 'Level 50', 5);
  const r75 = addRole('role-lvl75', 'Level 75', 6);
  const rHigh = addRole('role-high', 'Unmanageable High Role', 20);

  const memberRoles = new Collection([
    [unrelated.id, unrelated],
    [r5.id, r5],
    [r15.id, r15],
    [r30.id, r30],
    [r50.id, r50],
  ]);

  const userId = '111111111111111111';
  const member = {
    id: userId,
    displayName: 'YuriPlayer',
    toString: () => `<@${userId}>`,
    user: { id: userId, tag: 'YuriPlayer#0001', username: 'YuriPlayer' },
    roles: {
      cache: memberRoles,
      async add(role) {
        const id = typeof role === 'string' ? role : role.id;
        memberRoles.set(id, roles.get(id) ?? role);
      },
      async remove(role) {
        const id = typeof role === 'string' ? role : role.id;
        memberRoles.delete(id);
      },
    },
  };

  const guild = {
    id: 'guild-lvl',
    name: 'BANORANT CAFE',
    roles: {
      cache: roles,
      fetch: async (id) => roles.get(id) ?? null,
    },
    channels: { cache: new Collection() },
    members: {
      me: {
        permissions: perms(P.ManageRoles),
        roles: { highest: { position: 10 } },
      },
      cache: new Collection([[userId, member]]),
      fetch: async (id) => (id === userId ? member : null),
    },
  };
  member.guild = guild;

  const client = {
    db,
    guilds: { cache: new Collection([[guild.id, guild]]) },
  };

  const roleRewards = {
    5: r5.id,
    15: r15.id,
    30: r30.id,
    50: r50.id,
    75: r75.id,
  };

  return { db, client, guild, member, memberRoles, userId, roleRewards, roles, rHigh };
}

test('v4.3.1 | single-tier level roles: /synclevels, level-up (addXp), and /setlevel keep only highest earned role', async (t) => {
  const previousOwners = process.env.OWNER_IDS;
  process.env.OWNER_IDS = 'owner-1';
  t.after(() => {
    if (previousOwners === undefined) delete process.env.OWNER_IDS;
    else process.env.OWNER_IDS = previousOwners;
  });

  const { db, client, guild, member, memberRoles, userId, roleRewards, rHigh } = makeLevelGuildFixture();

  // Helper check
  assert.equal(resolveTargetLevelRole(roleRewards, 99).targetRoleId, 'role-lvl75');
  assert.equal(resolveTargetLevelRole(roleRewards, 29).targetRoleId, 'role-lvl15');
  assert.equal(resolveTargetLevelRole(roleRewards, 4).targetRoleId, null);

  await updateGuildConfig(client, guild.id, {
    leveling: {
      enabled: true,
      xpCooldown: 0,
      announceLevelUp: false,
      roleRewards,
    },
  });

  // Seed Level 99 member who previously accumulated Levels 5, 15, 30, 50 (missing 75)
  await db.set(getUserLevelKey(guild.id, userId), {
    level: 99,
    xp: 0,
    totalXp: calculateTotalXp(99, 0),
    lastMessage: 0,
  });

  // 1. /synclevels adds Level 75 and removes Levels 5, 15, 30, 50 while preserving Verified
  const syncInteraction = {
    client,
    guild,
    guildId: guild.id,
    user: { id: 'owner-1', tag: 'Owner#0001' },
    options: { getUser: () => null },
    async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
    async editReply(payload) { this.response = payload; return payload; },
  };
  await synclevelsCommand.execute(syncInteraction);
  assert.equal(syncInteraction.deferFlags, MessageFlags.Ephemeral);
  assert.deepEqual([...memberRoles.keys()].sort(), ['role-lvl75', 'role-verified']);
  const syncDesc = syncInteraction.response.embeds[0].toJSON().description;
  assert.match(syncDesc, /Roles added \/ re-awarded: \*\*1\*\*/);
  assert.match(syncDesc, /Lower\/outdated roles removed: \*\*4\*\*/);

  // 2. Demoting via /setlevel to Level 20 swaps cleanly from Level 75 -> Level 15
  const runSetLevel = async (level) => {
    const inter = {
      client,
      guild,
      guildId: guild.id,
      user: { id: 'owner-1', tag: 'Owner#0001' },
      memberPermissions: perms(P.Administrator),
      options: {
        getUser: () => member.user,
        getMember: () => member,
        getInteger: (name) => (name === 'level' ? level : 0),
        getBoolean: () => false,
      },
      async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
      async editReply(payload) { this.response = payload; return payload; },
    };
    await setlevelCommand.execute(inter);
    return inter.response.content;
  };

  const demoteMsg = await runSetLevel(20);
  assert.deepEqual([...memberRoles.keys()].sort(), ['role-lvl15', 'role-verified']);
  assert.match(demoteMsg, /added <@&role-lvl15>.*removed <@&role-lvl75>/);

  // 3. Demoting via /setlevel below lowest milestone (Level 3) removes all level roles
  const belowMinMsg = await runSetLevel(3);
  assert.deepEqual([...memberRoles.keys()].sort(), ['role-verified']);
  assert.match(belowMinMsg, /removed <@&role-lvl15>/);

  // 4. Leveling up via addXp from Level 4 (holding stale Level 5/15) across Level 30 -> holds ONLY Level 30
  await db.set(getUserLevelKey(guild.id, userId), {
    level: 4,
    xp: 0,
    totalXp: calculateTotalXp(4, 0),
    lastMessage: 0,
  });
  memberRoles.set('role-lvl5', guild.roles.cache.get('role-lvl5'));
  memberRoles.set('role-lvl15', guild.roles.cache.get('role-lvl15'));
  const xpToLevel30 = calculateTotalXp(30, 0) - calculateTotalXp(4, 0);
  const xpRes = await addXp(client, guild, member, xpToLevel30);
  assert.equal(xpRes.leveledUp, true);
  assert.equal(xpRes.level, 30);
  assert.deepEqual([...memberRoles.keys()].sort(), ['role-lvl30', 'role-verified']);

  // 5. Hierarchy safety: unmanageable target role above bot highest role fails safely without crashing
  await updateGuildConfig(client, guild.id, {
    leveling: {
      enabled: true,
      xpCooldown: 0,
      announceLevelUp: false,
      roleRewards: { ...roleRewards, 100: rHigh.id },
    },
  });
  await db.set(getUserLevelKey(guild.id, userId), {
    level: 100,
    xp: 0,
    totalXp: calculateTotalXp(100, 0),
    lastMessage: 0,
  });
  const warnMock = t.mock.method(logger, 'warn', () => {});
  const summary = await reconcileLevelRoles(client, guild.id, { userId });
  assert.equal(summary.errors, 1);
  assert.equal(memberRoles.has(rHigh.id), false);
  assert.equal(warnMock.mock.callCount() >= 1, true);
});

test('v4.3.1 | /play handles misspelled, empty, errored, and thrown searches cleanly without UNKNOWN_ERROR or dead players', async (t) => {
  t.mock.method(logger, 'warn', () => {});
  const db = new MemoryStorage();
  const guildId = '123456789012345678';
  const vcId = '223456789012345678';

  const makePlayInteraction = (client, query) => ({
    client,
    id: 'play-int',
    commandName: 'play',
    guildId,
    channelId: '323456789012345678',
    user: { id: 'u1', tag: 'User#0001' },
    member: { id: 'u1', voice: { channelId: vcId, channel: { id: vcId, members: [] } } },
    options: { getString: () => query },
    deferred: false,
    async deferReply() { this.deferred = true; },
    async editReply(payload) { this.response = payload; return payload; },
    async reply(payload) { this.response = payload; return payload; },
  });

  // 1. Misspelled query returning empty on primary + scsearch fallback creates NO dead player & returns clean V2 card
  const searchSources = [];
  const healthyNode = {
    id: 'node-1',
    connected: true,
    info: { version: '4.2.1' },
    sessionId: 'sess-1',
    search: async ({ source }) => {
      searchSources.push(source);
      return { loadType: 'empty', tracks: [] };
    },
  };
  const ll = Object.assign(new EventEmitter(), {
    initiated: true,
    useable: true,
    players: new Map(),
    getPlayer: (id) => ll.players.get(id) ?? null,
    createPlayer: t.mock.fn(() => { throw new Error('Should not create player on empty search'); }),
    nodeManager: Object.assign(new EventEmitter(), {
      nodes: new Map([['node-1', healthyNode]]),
      leastUsedNodes: () => [healthyNode],
      disconnectAll: async () => {},
    }),
  });
  const client = { db, user: { id: 'bot' }, guilds: { cache: new Map() } };
  const music = client.music = new MusicManager(client, { nodes: [{ id: 'node-1', host: 'x', authorization: 'y' }], lavalinkFactory: () => ll });
  music.lavalink = ll;

  const misspelled = makePlayInteraction(client, 'zzzxqqq misspelled songg');
  await playCommand.execute(misspelled);
  assert.deepEqual(searchSources, ['ytsearch', 'scsearch']);
  assert.equal(ll.createPlayer.mock.callCount(), 0);
  assert.equal(ll.players.size, 0);
  validateV2Components(misspelled.response.components);
  assert.match(extractV2Text(misspelled.response), /No tracks found for "zzzxqqq misspelled songg"\./);
  assert.doesNotMatch(extractV2Text(misspelled.response), /UNKNOWN_ERROR/);

  // 2. Primary ytsearch empty -> scsearch fallback succeeds and queues track cleanly
  const scTrack = { encoded: 'sc-1', info: { title: 'Found On SC', author: 'Artist', duration: 120_000, isStream: false } };
  healthyNode.search = async ({ source }) => (
    source === 'ytsearch'
      ? { loadType: 'empty', tracks: [] }
      : { loadType: 'search', tracks: [scTrack] }
  );
  const createdPlayer = {
    guildId,
    voiceChannelId: vcId,
    textChannelId: '323456789012345678',
    node: healthyNode,
    voice: { endpoint: 'ep', token: 'tok', sessionId: 'sid', channelId: vcId },
    playing: false,
    paused: false,
    data: new Map(),
    setData(k, v) { this.data.set(k, v); },
    getData(k) { return this.data.get(k); },
    queue: { current: null, tracks: [], add: async (tr) => { createdPlayer.queue.tracks.push(tr); } },
    connect: async () => {},
    play: async () => { createdPlayer.playing = true; createdPlayer.queue.current = scTrack; },
    destroy: async () => { ll.players.delete(guildId); },
  };
  ll.createPlayer = () => {
    ll.players.set(guildId, createdPlayer);
    return createdPlayer;
  };
  const fallbackPlay = makePlayInteraction(client, 'indie acoustic');
  await playCommand.execute(fallbackPlay);
  assert.match(fallbackPlay.response.content, /Playing \*\*Found On SC\*\*.*SoundCloud fallback/);

  // 3. Thrown search/network error never bubbles into UNKNOWN_ERROR
  createdPlayer.search = async () => { throw new Error('ECONNRESET upstream socket'); };
  const errored = makePlayInteraction(client, 'broken query');
  await playCommand.execute(errored);
  validateV2Components(errored.response.components);
  assert.match(extractV2Text(errored.response), /Could not search for "broken query"/);
  assert.doesNotMatch(extractV2Text(errored.response), /UNKNOWN_ERROR/);

  // 4. Thrown voice handshake / enqueue error returns clean V2 card instead of crashing into UNKNOWN_ERROR
  createdPlayer.search = async () => ({ loadType: 'search', tracks: [scTrack] });
  music.enqueue = async () => { throw new Error('Voice handshake failed. Please try /reconnect.'); };
  const voiceFail = makePlayInteraction(client, 'good query');
  await playCommand.execute(voiceFail);
  validateV2Components(voiceFail.response.components);
  assert.match(extractV2Text(voiceFail.response), /Voice handshake failed\. Please try \/reconnect\./);
  assert.doesNotMatch(extractV2Text(voiceFail.response), /UNKNOWN_ERROR/);

  await music.shutdown();
});

test('v4.3.1 | persisted stay247 hydrates onto created, restored, and idle-retired players so UI displays 24/7: On', async () => {
  const db = new MemoryStorage();
  const guildId = '111111111111111112';
  const vcId = '222222222222222223';
  const tcId = '333333333333333334';

  await updateGuildMusicConfig(db, guildId, {
    stay247: { enabled: true, voiceChannelId: vcId, textChannelId: tcId },
    autoplay: true,
    defaultVolume: 75,
  });

  const panelEdits = [];
  const panelMessage = {
    id: 'panel-msg-1',
    flags: MessageFlags.IsComponentsV2,
    async edit(payload) { panelEdits.push(payload); },
    async delete() {},
  };
  const textChannel = {
    id: tcId,
    send: async () => panelMessage,
    messages: { fetch: async () => panelMessage },
  };
  const voiceChannel = { id: vcId, members: new Collection() };
  const guild = {
    id: guildId,
    channels: { cache: new Collection([[vcId, voiceChannel], [tcId, textChannel]]) },
  };

  const healthyNode = { id: 'node-1', connected: true, info: { version: '4.2.1' }, sessionId: 'sess-1' };
  const makePlayerObj = (opts) => {
    const store = new Map();
    return {
      ...opts,
      node: healthyNode,
      playing: false,
      paused: false,
      repeatMode: 'off',
      queue: { current: null, tracks: [] },
      setData: (k, v) => store.set(k, v),
      getData: (k) => store.get(k),
      connect: async () => {},
      destroy: async () => { ll.players.delete(opts.guildId); },
    };
  };
  const ll = Object.assign(new EventEmitter(), {
    initiated: true,
    useable: true,
    players: new Map(),
    getPlayer: (id) => ll.players.get(id) ?? null,
    createPlayer: (opts) => {
      const p = makePlayerObj(opts);
      ll.players.set(opts.guildId, p);
      return p;
    },
    nodeManager: Object.assign(new EventEmitter(), {
      nodes: new Map([['node-1', healthyNode]]),
      leastUsedNodes: () => [healthyNode],
      disconnectAll: async () => {},
    }),
  });

  const client = {
    db,
    user: { id: 'bot' },
    guilds: { cache: new Collection([[guildId, guild]]) },
    channels: { cache: new Collection([[tcId, textChannel]]) },
  };
  const music = client.music = new MusicManager(client, {
    nodes: [{ id: 'node-1', host: 'x', authorization: 'y' }],
    lavalinkFactory: () => ll,
  });
  music.lavalink = ll;
  music.attachListeners();

  // 1. Newly created player via getOrCreatePlayer hydrates stay247 from MongoDB
  const player = await music.getOrCreatePlayer({ guildId, voiceChannelId: vcId, textChannelId: tcId });
  assert.equal(player.getData('stay247'), true);
  assert.equal(player.stay247, true);

  // Even without passing guildConfig explicitly, Now Playing UI shows 24/7: On
  const npPayload = buildNowPlayingPayload(player);
  assert.match(extractV2Text(npPayload), /24\/7: On/);

  // 2. When queueEnd retires the panel in 24/7 mode, Idle card preserves 24/7: On (never flips to 24/7: Off)
  music.panels.set(guildId, tcId, panelMessage.id);
  ll.emit('queueEnd', player);
  await flush();
  await flush();
  assert.equal(panelEdits.length, 1);
  assert.match(extractV2Text(panelEdits[0]), /Music Player · Idle/);
  assert.match(extractV2Text(panelEdits[0]), /24\/7: On/);
  assert.equal(music.idleTimers.size, 0);

  // 3. restore247Guilds also hydrates stay247 onto restored players
  ll.players.delete(guildId);
  const restored = await music.restore247Guilds();
  assert.equal(restored.restored, 1);
  const restoredPlayer = music.getPlayer(guildId);
  assert.equal(restoredPlayer.getData('stay247'), true);
  assert.match(extractV2Text(buildControlPanelPayload(restoredPlayer)), /24\/7: On/);

  // 4. Disabling via /247 updates runtime player.stay247 to false
  const disableInteraction = {
    client,
    guildId,
    channelId: tcId,
    commandName: '247',
    user: { id: 'admin-1' },
    member: { id: 'admin-1', voice: { channelId: vcId }, permissions: perms(P.Administrator) },
    memberPermissions: perms(P.Administrator),
    options: { getBoolean: () => false },
    async deferReply() { this.deferred = true; },
    async editReply(payload) { this.response = payload; return payload; },
  };
  await command247.execute(disableInteraction);
  assert.equal(restoredPlayer.getData('stay247'), false);
  assert.match(extractV2Text(buildControlPanelPayload(restoredPlayer)), /24\/7: Off/);

  await music.shutdown();
});

test('v4.3.1 | voice reset waits event-driven for fresh credentials despite delayed 4014, and trackError does single bounded fallback + visible error', async (t) => {
  const warnSpy = t.mock.method(logger, 'warn', () => {});
  const db = new MemoryStorage();
  const guildId = '111111111111111119';
  const vcId = '222222222222222229';
  const tcId = '333333333333333339';

  await updateGuildMusicConfig(db, guildId, {
    stay247: { enabled: true, voiceChannelId: vcId, textChannelId: tcId },
  });

  const channelMessages = [];
  const panelEdits = [];
  const panelMsg = {
    id: 'panel-err-1',
    flags: MessageFlags.IsComponentsV2,
    async edit(payload) { panelEdits.push(payload); },
    async delete() {},
  };
  const textChannel = {
    id: tcId,
    async send(payload) { channelMessages.push(payload); return panelMsg; },
    messages: { fetch: async () => panelMsg },
  };
  const guild = {
    id: guildId,
    channels: { cache: new Collection([[vcId, { id: vcId, members: new Collection() }], [tcId, textChannel]]) },
  };
  const client = {
    db,
    user: { id: 'bot' },
    guilds: { cache: new Collection([[guildId, guild]]) },
    channels: { cache: new Collection([[tcId, textChannel]]) },
  };

  const nodes = parseLavalinkNodes({
    LAVALINK_NODES: JSON.stringify([
      { id: 'elixir-1', host: 'elixir.invalid', authorization: 'pw1', secure: true },
      { id: 'cratehost-1', host: 'crate.invalid', authorization: 'pw2', secure: true },
    ]),
  });
  const music = client.music = new MusicManager(client, { nodes });
  const ll = music.lavalink = music.createLavalinkInstance(client.user);
  ll.initiated = true;
  music.attachListeners();

  const [elixir, cratehost] = [...ll.nodeManager.nodes.values()];
  for (const n of [elixir, cratehost]) {
    Object.defineProperty(n, 'connected', { value: true, writable: true });
    n.info = { version: '4.2.1' };
    n.sessionId = `${n.id}-sess`;
    n.request = async () => undefined;
  }

  const player = ll.createPlayer({ node: elixir, guildId, voiceChannelId: vcId, textChannelId: tcId });
  player.voice = { endpoint: 'old.discord.media', token: 'old-tok', sessionId: 'old-sid', channelId: vcId };
  player.connected = true;

  // 1. Voice reset survives delayed 4014 from intentional disconnect() and waits for fresh credentials before play()
  const order = [];
  guild.shard = {
    send({ d }) {
      if (!d.channel_id) {
        order.push('gw-disconnect');
        music.sendRawData({ t: 'VOICE_STATE_UPDATE', d: { user_id: 'bot', guild_id: guildId, channel_id: null, session_id: 'old-sid' } });
        // Delayed 4014 from old socket arrives right after connect begins
        setTimeout(() => {
          ll.emit('playerSocketClosed', player, { code: 4014, reason: 'Disconnected.' });
        }, 10);
        return;
      }
      order.push('gw-connect');
      setTimeout(() => {
        music.sendRawData({ t: 'VOICE_STATE_UPDATE', d: { user_id: 'bot', guild_id: guildId, channel_id: vcId, session_id: 'fresh-sid' } });
        music.sendRawData({ t: 'VOICE_SERVER_UPDATE', d: { guild_id: guildId, endpoint: 'fresh.discord.media', token: 'fresh-tok' } });
      }, 30);
    },
  };

  const ytTrack = {
    encoded: 'yt-encoded-1',
    info: { title: 'Unavailable Song', author: 'Singer', sourceName: 'youtube', identifier: 'yt1', duration: 180_000 },
    requester: { id: 'u1' },
  };
  player.queue.current = ytTrack;
  player.play = t.mock.fn(async () => {
    order.push(`play:${player.voice.token}:${player.voice.sessionId}`);
    player.playing = true;
  });
  player.filterManager.applyPlayerFilters = async () => {};

  await music.resetVoice(player);
  assert.deepEqual(order, ['gw-disconnect', 'gw-connect', 'play:fresh-tok:fresh-sid']);
  assert.equal(player.getData('stay247'), true);

  // 2. trackError logs full diagnostics + performs ONE bounded scsearch fallback
  player.playing = false;
  const scFallbackTrack = {
    encoded: 'sc-encoded-1',
    info: { title: 'Unavailable Song', author: 'Singer', sourceName: 'soundcloud', identifier: 'sc1', duration: 180_000 },
    requester: { id: 'u1' },
  };
  player.search = t.mock.fn(async ({ source, query }) => {
    assert.equal(source, 'scsearch');
    assert.equal(query, 'Unavailable Song Singer');
    return { loadType: 'search', tracks: [scFallbackTrack] };
  });

  ll.emit('trackError', player, ytTrack, {
    exception: {
      message: 'All clients failed to load the item.',
      severity: 'SUSPICIOUS',
      cause: 'Video unavailable',
    },
  });
  await music.trackErrorRecoveries.get(player);

  // Verify full structured log
  const trackErrLog = warnSpy.mock.calls.map((c) => String(c.arguments[0])).find((msg) => msg.includes('trackError'));
  assert.ok(trackErrLog, 'Expected trackError log');
  assert.match(trackErrLog, /nodeId=elixir-1/);
  assert.match(trackErrLog, /title="Unavailable Song"/);
  assert.match(trackErrLog, /source=youtube/);
  assert.match(trackErrLog, /severity=SUSPICIOUS/);
  assert.match(trackErrLog, /cause=Video unavailable/);

  // Fallback played SoundCloud candidate
  assert.equal(player.search.mock.callCount(), 1);
  assert.equal(player.queue.current, scFallbackTrack);
  assert.equal(player.playing, true);

  // 3. If the fallback track ALSO fails with trackError, DO NOT loop infinitely — surface visible error + preserve 24/7: On
  player.playing = false;
  player.queue.current = null;
  player.changeNode = t.mock.fn(async () => {});
  music.panels.set(guildId, tcId, panelMsg.id);

  ll.emit('trackError', player, scFallbackTrack, {
    exception: { message: 'Stream 403', severity: 'COMMON', cause: 'Forbidden' },
  });
  ll.emit('queueEnd', player);
  await flush();
  await music.trackErrorRecoveries.get(player);
  await flush();

  // Bounded: search was NOT called a second time, changeNode was NOT called for already-retried fallback
  assert.equal(player.search.mock.callCount(), 1);
  assert.equal(player.changeNode.mock.callCount(), 0);

  // Visible error surfaced on the panel (with 24/7: On preserved!) instead of silent Idle
  assert.equal(panelEdits.length, 1);
  const errPanelText = extractV2Text(panelEdits[0]);
  assert.match(errPanelText, /Could not stream \*\*Unavailable Song\*\* \(source playback failed\)/);
  assert.match(errPanelText, /24\/7: On/);
  assert.doesNotMatch(errPanelText, /Music Player · Idle/);

  // 4. When trackError fails with NO existing panel (e.g. instant fail before trackStart), sends V2 error card to music channel
  music.panels.delete(guildId);
  const secondTrack = {
    encoded: 'yt-encoded-2',
    info: { title: 'Instant Fail Track', author: 'Band', sourceName: 'youtube', identifier: 'yt2' },
  };
  player.search = async () => ({ loadType: 'empty', tracks: [] });
  player.changeNode = async () => { throw new Error('Alt node busy'); };
  ll.emit('trackError', player, secondTrack, {
    exception: { message: 'No formats', severity: 'FAULT', cause: 'Cipher' },
  });
  await music.trackErrorRecoveries.get(player);
  await flush();

  assert.equal(channelMessages.length, 1);
  validateV2Components(channelMessages[0].components);
  assert.match(extractV2Text(channelMessages[0]), /Could not stream \*\*Instant Fail Track\*\*/);

  await music.shutdown();
});
