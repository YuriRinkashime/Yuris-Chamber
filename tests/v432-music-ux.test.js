import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import { Collection, ComponentType, MessageFlags } from 'discord.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import {
  ControlPanelTracker,
  MUSIC_BUTTON_IDS,
  PANEL_TICK_INTERVAL_MS,
  PANEL_TICK_MIN_GAP_MS,
  buildControlPanelButtons,
  buildControlPanelPayload,
  fetchLatestMessage,
  isBotMusicPanelMessage,
} from '../src/music/controlPanel.js';
import {
  MUSIC_SOURCE_CHOICES,
  MusicManager,
  parseHttpUrl,
  resolveSpotifyOembed,
} from '../src/music/musicManager.js';
import { evaluateMusicAccess } from '../src/music/djGuard.js';
import { updateGuildMusicConfig } from '../src/music/musicState.js';
import { stopTaskTimers } from '../src/utils/taskTimers.js';
import loadInteractions from '../src/handlers/loaders/interactions.js';
import { loadCommands } from '../src/handlers/loaders/commandLoader.js';
import interactionCreate from '../src/events/interactionCreate.js';
import playCommand from '../src/commands/Music/play.js';
import stopCommand from '../src/commands/Music/stop.js';
import searchCommand from '../src/commands/Music/search.js';
import searchSelectHandler from '../src/interactions/selectMenus/music/search.js';
import volumeCommand from '../src/commands/Music/volume.js';
import nowplayingCommand from '../src/commands/Music/nowplaying.js';
import {
  countV2Components,
  extractV2InteractiveComponents,
  extractV2Text,
  validateV2Components,
} from '../src/utils/componentsV2.js';
import { logger } from '../src/utils/logger.js';

Object.assign(process.env, { LOG_TO_FILE: '0', LOG_LEVEL: 'error', NODE_ENV: 'test' });

function makeChannel(id) {
  const messages = new Map();
  let seq = 0;
  const channel = {
    id,
    lastMessageId: null,
    sentPayloads: [],
    deletedIds: [],
    editedIds: [],
    async send(payload) {
      const msgId = `${id}-msg-${++seq}`;
      const msg = {
        id: msgId,
        flags: payload.flags ?? MessageFlags.IsComponentsV2,
        lastPayload: payload,
        edits: [],
        async edit(editPayload) {
          this.lastPayload = editPayload;
          this.edits.push(editPayload);
          channel.editedIds.push(msgId);
          return this;
        },
        async delete() {
          channel.deletedIds.push(msgId);
          messages.delete(msgId);
        },
      };
      messages.set(msgId, msg);
      channel.lastMessageId = msgId;
      channel.sentPayloads.push({ id: msgId, payload });
      return msg;
    },
    messages: {
      cache: messages,
      async fetch(msgId) {
        const found = messages.get(msgId);
        if (!found) {
          const err = new Error('Unknown Message');
          err.code = 10008;
          throw err;
        }
        return found;
      },
    },
  };
  return channel;
}

function makeTrack(title = 'Die For You', overrides = {}) {
  return {
    encoded: `enc-${title}`,
    info: {
      title,
      author: 'VALORANT',
      duration: 210_000,
      uri: 'https://www.youtube.com/watch?v=h7MYJghRWt0',
      artworkUrl: 'https://cdn.example.com/art.png',
      isStream: false,
      ...overrides,
    },
    requester: { id: '111111111111111111' },
  };
}

test('v4.3.2 | inline Vol - / Vol + buttons and /volume clamp 0-100, allow same-VC members, and refresh V2 panel within limits', async (t) => {
  const db = new MemoryStorage();
  const guildId = '111111111111111111';
  const vcId = '222222222222222222';
  const otherVcId = '222222222222222229';
  const tcId = '333333333333333333';

  const channel = makeChannel(tcId);
  const client = {
    db,
    user: { id: 'bot-1' },
    buttons: new Map(),
    selectMenus: new Map(),
    modals: new Map(),
    channels: { cache: new Collection([[tcId, channel]]) },
    guilds: { cache: new Collection() },
  };
  await loadInteractions(client);

  // Vol - and Vol + are registered in button loader
  assert.ok(client.buttons.has(MUSIC_BUTTON_IDS.VOL_DOWN));
  assert.ok(client.buttons.has(MUSIC_BUTTON_IDS.VOL_UP));

  // Verify panel layout: <= 4 button rows, <= 40 total components, Queue + Vol - + Vol + together, disabled on Idle
  const player = {
    guildId,
    voiceChannelId: vcId,
    textChannelId: tcId,
    volume: 95,
    repeatMode: 'off',
    paused: false,
    playing: true,
    position: 30_000,
    data: new Map(),
    getData(k) { return this.data.get(k); },
    setData(k, v) { this.data.set(k, v); },
    queue: { current: makeTrack('Neon Vibes'), tracks: [] },
    setVolume: t.mock.fn(async (v) => { player.volume = v; }),
  };

  const rows = buildControlPanelButtons(player);
  assert.ok(rows.length <= 4, `Expected <= 4 button rows, got ${rows.length}`);
  const lastRowIds = rows[rows.length - 1].toJSON().components.map((c) => c.custom_id);
  assert.deepEqual(lastRowIds, [MUSIC_BUTTON_IDS.QUEUE, MUSIC_BUTTON_IDS.VOL_DOWN, MUSIC_BUTTON_IDS.VOL_UP]);

  const activePayload = buildControlPanelPayload(player);
  validateV2Components(activePayload.components);
  assert.ok(countV2Components(activePayload.components) <= 40);
  const activeButtons = extractV2InteractiveComponents(activePayload);
  assert.equal(activeButtons.length, 11);
  assert.ok(activeButtons.every((b) => !b.disabled));

  const idlePayload = buildControlPanelPayload(null, null, { disabled: true });
  validateV2Components(idlePayload.components);
  const idleButtons = extractV2InteractiveComponents(idlePayload);
  assert.equal(idleButtons.length, 11);
  assert.ok(idleButtons.every((b) => b.disabled));

  // Access check: non-DJ listener in same VC with other listeners CAN use vol_down, vol_up, and volume; wrong VC is blocked
  const crowdVc = { id: vcId, members: [{ user: { bot: false } }, { user: { bot: false } }, { user: { bot: false } }] };
  const listenerInVc = {
    id: '444444444444444444',
    voice: { channelId: vcId, channel: crowdVc },
    roles: { cache: new Set() },
    permissions: { has: () => false },
  };
  const listenerWrongVc = {
    id: '555555555555555555',
    voice: { channelId: otherVcId, channel: { id: otherVcId, members: [] } },
    roles: { cache: new Set() },
    permissions: { has: () => false },
  };
  const guildCfg = { djRoleId: '999999999999999999' };

  for (const action of ['vol_down', 'vol_up', 'volume']) {
    assert.equal(
      evaluateMusicAccess({ userId: listenerInVc.id, member: listenerInVc, player, guildMusicConfig: guildCfg, action }).allowed,
      true,
      `Same-VC member should be allowed for ${action}`,
    );
    assert.equal(
      evaluateMusicAccess({ userId: listenerWrongVc.id, member: listenerWrongVc, player, guildMusicConfig: guildCfg, action }).code,
      'WRONG_VOICE_CHANNEL',
    );
  }

  // Wire tracker & music manager stub
  const tracker = new ControlPanelTracker();
  const panelMsg = await tracker.sendOrReplace(client, player);
  client.music = {
    configured: true,
    useable: true,
    panels: tracker,
    getPlayer: (id) => (id === guildId ? player : null),
  };

  const clickBtn = async (customId, member = listenerInVc) => {
    const inter = {
      client,
      guildId,
      channelId: tcId,
      customId,
      user: { id: member.id },
      member,
      deferred: false,
      deferUpdate: t.mock.fn(async function () { this.deferred = true; }),
      reply: t.mock.fn(async function (p) { this.response = p; return p; }),
      followUp: t.mock.fn(async function (p) { this.followUpPayload = p; return p; }),
    };
    await client.buttons.get(customId).execute(inter, client, []);
    return inter;
  };

  // Vol + from 95 -> clamps strictly to 100 and refreshes Now Playing card
  const up1 = await clickBtn(MUSIC_BUTTON_IDS.VOL_UP);
  assert.equal(up1.deferUpdate.mock.callCount(), 1);
  assert.equal(player.volume, 100);
  assert.equal(player.setVolume.mock.calls.at(-1).arguments[0], 100);
  assert.match(extractV2Text(panelMsg.lastPayload), /Vol: 100%/);

  // Vol + again at 100 -> stays clamped at 100
  await clickBtn(MUSIC_BUTTON_IDS.VOL_UP);
  assert.equal(player.volume, 100);

  // Vol - from 5 -> clamps strictly to 0 and refreshes Now Playing card
  player.volume = 5;
  await clickBtn(MUSIC_BUTTON_IDS.VOL_DOWN);
  assert.equal(player.volume, 0);
  assert.equal(player.setVolume.mock.calls.at(-1).arguments[0], 0);
  assert.match(extractV2Text(panelMsg.lastPayload), /Vol: 0%/);

  // Vol - again at 0 -> stays clamped at 0
  await clickBtn(MUSIC_BUTTON_IDS.VOL_DOWN);
  assert.equal(player.volume, 0);

  // Wrong VC clicking Vol + is denied ephemerally without deferUpdate
  const denied = await clickBtn(MUSIC_BUTTON_IDS.VOL_UP, listenerWrongVc);
  assert.equal(denied.deferUpdate.mock.callCount(), 0);
  assert.equal(denied.reply.mock.callCount(), 1);
  assert.equal(denied.reply.mock.calls[0].arguments[0].flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);

  // /volume allows non-DJ member in same VC, accepts 0-100, and immediately refreshes Now Playing card
  const volInter = {
    client,
    guildId,
    channelId: tcId,
    commandName: 'volume',
    user: { id: listenerInVc.id },
    member: listenerInVc,
    options: { getInteger: () => 40 },
    deferred: false,
    async deferReply() { this.deferred = true; },
    async editReply(p) { this.response = p; return p; },
  };
  await volumeCommand.execute(volInter);
  assert.equal(player.volume, 40);
  assert.match(volInter.response.content, /Volume set to \*\*40%\*\*/);
  assert.match(extractV2Text(panelMsg.lastPayload), /Vol: 40%/);
});

test('v4.3.2 | 15s auto-tick edits progress bar in place, enforces guardrails, never reposts, and cleans up on stop/10008/10003/shutdown', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const guildId = '111111111111111122';
  const tcId = '333333333333333322';
  const channel = makeChannel(tcId);
  const client = {
    stopping: false,
    activeJobs: new Set(),
    channels: { cache: new Collection([[tcId, channel]]) },
  };

  const player = {
    guildId,
    textChannelId: tcId,
    volume: 60,
    repeatMode: 'off',
    paused: false,
    playing: true,
    position: 10_000,
    queue: { current: makeTrack('Tick Song', { duration: 180_000, isStream: false }), tracks: [] },
  };

  const tracker = new ControlPanelTracker();
  const panelMsg = await tracker.sendOrReplace(client, player);
  assert.equal(channel.sentPayloads.length, 1);

  // Even if another user chats (lastMessageId changes), auto-tick MUST edit in place and NEVER repost
  channel.lastMessageId = 'user-chat-999';
  assert.equal(tracker.startAutoTick(client, player), true);
  assert.equal(tracker.hasAutoTick(guildId), true);

  // 1. Advance 15s -> progress bar edits in place with updated player.position
  player.position = 25_000;
  t.mock.timers.tick(PANEL_TICK_INTERVAL_MS);
  await flush();
  await flush();
  assert.equal(panelMsg.edits.length, 1);
  assert.equal(channel.sentPayloads.length, 1, 'Auto-tick must never repost');
  assert.equal(channel.deletedIds.length, 0, 'Auto-tick must never delete');
  assert.match(extractV2Text(panelMsg.lastPayload), /`0:25`/);

  // 2. Recently edited (< 3s ago) skips tick cleanly
  tracker.lastUpdatedAt.set(guildId, Date.now());
  player.position = 26_000;
  const skippedRecent = await tracker.runAutoTick(client, player);
  assert.equal(skippedRecent, false);
  assert.equal(panelMsg.edits.length, 1);

  // 3. In-flight edit skips tick cleanly
  tracker.lastUpdatedAt.set(guildId, Date.now() - PANEL_TICK_MIN_GAP_MS - 1000);
  tracker.inFlight.add(guildId);
  const skippedInFlight = await tracker.runAutoTick(client, player);
  assert.equal(skippedInFlight, false);
  tracker.inFlight.delete(guildId);
  assert.equal(panelMsg.edits.length, 1);

  // 4. Paused player skips and stops ticker immediately
  player.paused = true;
  t.mock.timers.tick(PANEL_TICK_INTERVAL_MS);
  await flush();
  assert.equal(tracker.hasAutoTick(guildId), false);
  assert.equal(panelMsg.edits.length, 1);

  // 5. Stream track refuses to start auto-tick
  player.paused = false;
  player.queue.current = makeTrack('Lo-Fi Radio', { isStream: true, duration: 0 });
  assert.equal(tracker.startAutoTick(client, player), false);
  assert.equal(tracker.hasAutoTick(guildId), false);

  // 6. 10008 Unknown Message on edit stops ticker immediately and removes dead panel
  player.queue.current = makeTrack('Tick Song', { duration: 180_000, isStream: false });
  assert.equal(tracker.startAutoTick(client, player), true);
  panelMsg.edit = async () => {
    const err = new Error('Unknown Message');
    err.code = 10008;
    throw err;
  };
  t.mock.timers.tick(PANEL_TICK_INTERVAL_MS);
  await flush();
  await flush();
  assert.equal(tracker.hasAutoTick(guildId), false);
  assert.equal(tracker.get(guildId), null);

  // 7. 10003 Unknown Channel stops ticker immediately
  const missingClient = {
    stopping: false,
    activeJobs: new Set(),
    channels: {
      cache: new Collection(),
      fetch: async () => {
        const err = new Error('Unknown Channel');
        err.code = 10003;
        throw err;
      },
    },
  };
  tracker.set(guildId, 'deleted-ch', 'panel-1');
  assert.equal(tracker.startAutoTick(missingClient, player), true);
  t.mock.timers.tick(PANEL_TICK_INTERVAL_MS);
  await flush();
  await flush();
  assert.equal(tracker.hasAutoTick(guildId), false);
  assert.equal(tracker.get(guildId), null);

  // 8. stopTaskTimers(client) (used by stopResources) clears active auto-tick intervals
  const freshChannel = makeChannel(tcId);
  const shutdownClient = {
    stopping: false,
    activeJobs: new Set(),
    channels: { cache: new Collection([[tcId, freshChannel]]) },
  };
  const freshMsg = await tracker.sendOrReplace(shutdownClient, player);
  assert.equal(tracker.startAutoTick(shutdownClient, player), true);
  stopTaskTimers(shutdownClient);
  t.mock.timers.tick(PANEL_TICK_INTERVAL_MS * 3);
  await flush();
  assert.equal(freshMsg.edits.length, 0);
  tracker.stopAllAutoTicks();
});

test('v4.3.2 | direct URLs bypass prefixes, source option routes & falls back cleanly, and Spotify oEmbed is strictly bounded to open.spotify.com', async (t) => {
  t.mock.method(logger, 'warn', () => {});
  const db = new MemoryStorage();
  const client = { db, user: { id: 'bot-1' }, guilds: { cache: new Collection() } };
  const music = new MusicManager(client, {
    nodes: [{ id: 'n1', host: 'x', authorization: 'y' }],
  });

  // Verify slash option choices exist on both /play and /search
  for (const cmd of [playCommand, searchCommand]) {
    const srcOpt = cmd.data.toJSON().options.find((o) => o.name === 'source');
    assert.ok(srcOpt, `${cmd.data.name} must define optional source option`);
    assert.equal(srcOpt.required, false);
    assert.deepEqual(srcOpt.choices.map((c) => c.value), MUSIC_SOURCE_CHOICES.map((c) => c.value));
    assert.deepEqual(srcOpt.choices.map((c) => c.value), [
      'auto', 'youtube', 'youtubemusic', 'soundcloud', 'spotify', 'applemusic', 'deezer',
    ]);
  }

  // 1. Direct URLs bypass ytsearch:/scsearch: prefixes
  const seenCalls = [];
  const track = makeTrack('Direct Track');
  const mockTarget = {
    search: async (req) => {
      seenCalls.push(req);
      return { loadType: 'track', tracks: [track] };
    },
  };
  for (const url of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    'https://soundcloud.com/artist/track',
    'https://music.apple.com/us/album/song/12345',
    'https://www.deezer.com/track/12345',
    'https://artist.bandcamp.com/track/demo',
    'https://www.twitch.tv/monstercat',
    'http://stream.example.org/radio.mp3',
  ]) {
    assert.ok(parseHttpUrl(url));
    seenCalls.length = 0;
    const res = await music.searchWithFallback(mockTarget, url, { id: 'u1' }, { source: 'soundcloud' });
    assert.equal(res.tracks.length, 1);
    assert.deepEqual(seenCalls, [{ query: url, source: 'link' }]);
  }

  // 2. Autocomplete handles pasted URLs cleanly without calling searchWithFallback
  const acClient = {
    music: {
      useable: true,
      getHealthyNodes: () => [{ id: 'n1' }],
      searchWithFallback: t.mock.fn(async () => ({ tracks: [] })),
    },
  };
  const pastedUrl = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';
  const urlChoices = await playCommand.autocomplete({
    guildId: 'g1',
    user: { id: 'u1' },
    createdTimestamp: Date.now(),
    options: { getFocused: () => pastedUrl },
  }, acClient);
  assert.equal(urlChoices.length, 1);
  assert.equal(urlChoices[0].value, pastedUrl);
  assert.ok(urlChoices[0].name.length <= 100);
  assert.equal(acClient.music.searchWithFallback.mock.callCount(), 0);

  // 3. Source option routing + LavaSrc fallback (spsearch/amsearch/dzsearch -> ytmsearch -> ytsearch -> scsearch)
  const routed = [];
  const lavaFallbackTarget = {
    search: async ({ query, source }) => {
      routed.push({ query, source });
      if (source === 'spsearch') throw new Error('Source spotify not supported on node');
      if (source === 'ytmsearch') return { loadType: 'empty', tracks: [] };
      if (source === 'ytsearch') return { loadType: 'search', tracks: [makeTrack('Resolved YT')] };
      return { loadType: 'empty', tracks: [] };
    },
  };
  const spRes = await music.searchWithFallback(lavaFallbackTarget, 'night dancer', { id: 'u1' }, { source: 'spotify' });
  assert.deepEqual(routed.map((r) => r.source), ['spsearch', 'ytmsearch', 'ytsearch']);
  assert.equal(spRes.tracks[0].info.title, 'Resolved YT');
  assert.equal(spRes.fallbackUsed, 'ytsearch');

  routed.length = 0;
  const dzTarget = {
    search: async ({ source }) => {
      routed.push(source);
      return source === 'scsearch'
        ? { loadType: 'search', tracks: [makeTrack('Resolved SC')] }
        : { loadType: 'empty', tracks: [] };
    },
  };
  const dzRes = await music.searchWithFallback(dzTarget, 'lofi', { id: 'u1' }, { source: 'deezer' });
  assert.deepEqual(routed, ['dzsearch', 'ytmsearch', 'ytsearch', 'scsearch']);
  assert.equal(dzRes.fallbackUsed, 'scsearch');

  // Direct SoundCloud choice only queries scsearch
  routed.length = 0;
  await music.searchWithFallback(dzTarget, 'lofi', { id: 'u1' }, { source: 'soundcloud' });
  assert.deepEqual(routed, ['scsearch']);

  // 4. Spotify oEmbed fallback triggers ONLY for open.spotify.com when Lavalink returns empty/error
  const oembedFetches = [];
  const fakeFetch = async (url, opts) => {
    oembedFetches.push({ url: String(url), redirect: opts?.redirect });
    return {
      ok: true,
      headers: new Headers({ 'content-length': '64' }),
      text: async () => JSON.stringify({ title: 'Never Gonna Give You Up', author_name: 'Rick Astley' }),
    };
  };

  // Host security check: lookalike domains MUST NOT trigger oEmbed
  assert.equal(await resolveSpotifyOembed('https://open.spotify.com.evil.test/track/123', { fetchImpl: fakeFetch }), null);
  assert.equal(await resolveSpotifyOembed('https://evil-open.spotify.com/track/123', { fetchImpl: fakeFetch }), null);
  assert.equal(await resolveSpotifyOembed('https://user:pass@open.spotify.com/track/123', { fetchImpl: fakeFetch }), null);
  assert.equal(oembedFetches.length, 0);

  const spCalls = [];
  const noLavaSrcTarget = {
    search: async (req) => {
      spCalls.push(req);
      if (req.source === 'link') return { loadType: 'empty', tracks: [] };
      if (req.source === 'ytmsearch') return { loadType: 'search', tracks: [makeTrack('Never Gonna Give You Up')] };
      return { loadType: 'empty', tracks: [] };
    },
  };
  const spUrlRes = await music.searchWithFallback(
    noLavaSrcTarget,
    'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
    { id: 'u1' },
    { fetchImpl: fakeFetch },
  );
  assert.equal(oembedFetches.length, 1);
  assert.match(oembedFetches[0].url, /^https:\/\/open\.spotify\.com\/oembed\?url=/);
  assert.equal(oembedFetches[0].redirect, 'error');
  assert.deepEqual(spCalls, [
    { query: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT', source: 'link' },
    { query: 'Never Gonna Give You Up Rick Astley', source: 'ytmsearch' },
  ]);
  assert.equal(spUrlRes.tracks[0].info.title, 'Never Gonna Give You Up');
  assert.equal(spUrlRes.fallbackUsed, 'spotify_oembed');

  // 5. Unsupported non-Spotify URL (e.g. Apple Music without LavaSrc) returns friendly V2 notice, no oEmbed call
  oembedFetches.length = 0;
  const unsupportedNode = {
    id: 'n1',
    connected: true,
    info: { version: '4.2.1' },
    sessionId: 's1',
    search: async () => ({ loadType: 'empty', tracks: [] }),
  };
  const ll = Object.assign(new EventEmitter(), {
    initiated: true,
    useable: true,
    players: new Map(),
    getPlayer: () => null,
    nodeManager: Object.assign(new EventEmitter(), {
      nodes: new Map([['n1', unsupportedNode]]),
      leastUsedNodes: () => [unsupportedNode],
      disconnectAll: async () => {},
    }),
  });
  music.lavalink = ll;
  client.music = music;

  const applePlayInter = {
    client,
    guildId: 'g-apple',
    channelId: 'tc-apple',
    commandName: 'play',
    user: { id: 'u1' },
    member: { id: 'u1', voice: { channelId: 'vc-1', channel: { id: 'vc-1', members: [] } } },
    options: { getString: (name) => (name === 'query' ? 'https://music.apple.com/us/album/song/12345' : null) },
    deferred: false,
    async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
    async editReply(p) { this.response = p; return p; },
  };
  await playCommand.execute(applePlayInter);
  assert.equal(applePlayInter.deferFlags, MessageFlags.Ephemeral);
  assert.equal(oembedFetches.length, 0);
  validateV2Components(applePlayInter.response.components);
  const noticeText = extractV2Text(applePlayInter.response);
  assert.match(noticeText, /Unsupported link source/);
  assert.match(noticeText, /Apple Music/);

  await music.shutdown();
});

test('v4.3.2 | sticky single-message panel edits in place when newest, deletes+reposts on chat or channel change, serializes concurrent /play, keeps /play ephemeral, and preserves 24/7: On', async (t) => {
  const db = new MemoryStorage();
  const guildId = '111111111111111199';
  const vcId = '222222222222222299';
  const tcA = makeChannel('333333333333333391');
  const tcB = makeChannel('333333333333333392');

  await updateGuildMusicConfig(db, guildId, {
    stay247: { enabled: true, voiceChannelId: vcId, textChannelId: tcA.id },
    defaultVolume: 70,
  });

  const healthyNode = {
    id: 'n1',
    connected: true,
    info: { version: '4.2.1' },
    sessionId: 'sess-1',
    search: async ({ query }) => ({ loadType: 'search', tracks: [makeTrack(query)] }),
  };

  let createdPlayer;
  const ll = Object.assign(new EventEmitter(), {
    initiated: true,
    useable: true,
    players: new Map(),
    getPlayer: (id) => ll.players.get(id) ?? null,
    createPlayer: (opts) => {
      const store = new Map();
      createdPlayer = {
        ...opts,
        node: healthyNode,
        voice: { endpoint: 'ep', token: 'tok', sessionId: 'sid', channelId: opts.voiceChannelId },
        playing: false,
        paused: false,
        repeatMode: 'off',
        position: 0,
        setData: (k, v) => store.set(k, v),
        getData: (k) => store.get(k),
        search: healthyNode.search,
        queue: {
          current: null,
          tracks: [],
          async add(tr) {
            if (Array.isArray(tr)) this.tracks.push(...tr);
            else this.tracks.push(tr);
          },
        },
        connect: async () => {},
        play: async () => {
          const next = createdPlayer.queue.tracks.shift();
          createdPlayer.queue.current = next;
          createdPlayer.playing = true;
          ll.emit('trackStart', createdPlayer, next);
        },
        destroy: async () => { ll.players.delete(opts.guildId); },
      };
      ll.players.set(opts.guildId, createdPlayer);
      return createdPlayer;
    },
    nodeManager: Object.assign(new EventEmitter(), {
      nodes: new Map([['n1', healthyNode]]),
      leastUsedNodes: () => [healthyNode],
      disconnectAll: async () => {},
    }),
  });

  const guild = {
    id: guildId,
    channels: { cache: new Collection([[vcId, { id: vcId, members: new Collection() }], [tcA.id, tcA], [tcB.id, tcB]]) },
  };
  const client = {
    db,
    user: { id: 'bot-1' },
    cooldowns: new Map(),
    commands: new Collection(),
    buttons: new Map(),
    selectMenus: new Map(),
    modals: new Map(),
    guilds: { cache: new Collection([[guildId, guild]]) },
    channels: { cache: new Collection([[tcA.id, tcA], [tcB.id, tcB]]) },
  };
  await loadCommands(client);
  await loadInteractions(client);

  const music = client.music = new MusicManager(client, {
    nodes: [{ id: 'n1', host: 'x', authorization: 'y' }],
    lavalinkFactory: () => ll,
  });
  music.lavalink = ll;
  music.attachListeners();

  const makePlaySlash = (query, channelId = tcA.id) => ({
    client,
    id: `int-${query}`,
    commandName: 'play',
    guildId,
    guild,
    channelId,
    channel: channelId === tcA.id ? tcA : tcB,
    user: { id: 'u1', tag: 'User#0001' },
    member: { id: 'u1', voice: { channelId: vcId, channel: { id: vcId, members: [] } } },
    options: {
      data: [{ name: 'query', type: 3, value: query }],
      getString: (name) => (name === 'query' ? query : null),
      getSubcommandGroup: () => null,
      getSubcommand: () => null,
    },
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    deferred: false,
    async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
    async editReply(p) { this.response = p; return p; },
    async reply(p) { this.response = p; return p; },
  });

  // 1. First /play via interactionCreate defers EPHEMERALLY and posts 1 public Now Playing panel with 24/7: On
  const firstPlay = makePlaySlash('Song One', tcA.id);
  await interactionCreate.execute(firstPlay, client);
  await flush();
  await flush();
  assert.equal(firstPlay.deferFlags, MessageFlags.Ephemeral);
  assert.match(firstPlay.response.content, /Now Playing \*\*Song One\*\*/);
  assert.equal(tcA.sentPayloads.length, 1);
  assert.equal(tcA.deletedIds.length, 0);
  const firstPanelId = tcA.sentPayloads[0].id;
  assert.equal(music.panels.get(guildId).messageId, firstPanelId);
  assert.match(extractV2Text(tcA.messages.cache.get(firstPanelId).lastPayload), /24\/7: On/);

  // 2. Second /play while panel is STILL newest (lastMessageId === panel.id) -> EDITS IN PLACE (zero delete, zero repost!)
  const secondPlay = makePlaySlash('Song Two', tcA.id);
  await playCommand.execute(secondPlay);
  assert.equal(secondPlay.deferFlags, MessageFlags.Ephemeral);
  assert.match(secondPlay.response.content, /Added \*\*Song Two\*\* to queue \(#1\)/);
  assert.equal(tcA.sentPayloads.length, 1, 'Should edit in place when panel is newest');
  assert.equal(tcA.deletedIds.length, 0);
  assert.equal(tcA.editedIds.includes(firstPanelId), true);
  assert.match(extractV2Text(tcA.messages.cache.get(firstPanelId).lastPayload), /Up Next: \*\*1\*\* track/);
  assert.match(extractV2Text(tcA.messages.cache.get(firstPanelId).lastPayload), /24\/7: On/);

  // 3. Another user chats (lastMessageId changes) -> third /play DELETES old panel and posts a fresh one at bottom
  tcA.lastMessageId = 'user-chatted-after-panel';
  const thirdPlay = makePlaySlash('Song Three', tcA.id);
  await playCommand.execute(thirdPlay);
  assert.equal(tcA.deletedIds.length, 1);
  assert.equal(tcA.deletedIds[0], firstPanelId);
  assert.equal(tcA.sentPayloads.length, 2);
  const secondPanelId = tcA.sentPayloads[1].id;
  assert.equal(music.panels.get(guildId).messageId, secondPanelId);
  assert.equal(tcA.messages.cache.size, 1, 'Only 1 panel should exist in channel A');
  assert.match(extractV2Text(tcA.messages.cache.get(secondPanelId).lastPayload), /24\/7: On/);

  // 4. /nowplaying in a DIFFERENT text channel deletes old panel from tcA and posts fresh panel at bottom of tcB
  const npInter = {
    client,
    guildId,
    channelId: tcB.id,
    commandName: 'nowplaying',
    user: { id: 'u1' },
    member: { id: 'u1', voice: { channelId: vcId } },
    deferred: false,
    async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
    async editReply(p) { this.response = p; return p; },
  };
  await nowplayingCommand.execute(npInter);
  assert.equal(npInter.deferFlags, MessageFlags.Ephemeral);
  assert.equal(tcA.messages.cache.size, 0, 'Old panel in channel A must be deleted');
  assert.equal(tcB.sentPayloads.length, 1);
  const panelInBId = tcB.sentPayloads[0].id;
  assert.deepEqual(music.panels.get(guildId), { channelId: tcB.id, messageId: panelInBId });
  assert.match(extractV2Text(tcB.messages.cache.get(panelInBId).lastPayload), /24\/7: On/);

  // 5. /search selection obeys sticky single-panel rule (when user chatted in tcB, replaces panel at bottom)
  tcB.lastMessageId = 'user-chatted-in-b';
  const searchInter = {
    client,
    id: 'search-req-1',
    guildId,
    channelId: tcB.id,
    commandName: 'search',
    user: { id: 'u1' },
    member: { id: 'u1', voice: { channelId: vcId, channel: { id: vcId, members: [] } } },
    options: { getString: (n) => (n === 'query' ? 'Search Pick' : null) },
    deferred: false,
    async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
    async editReply(p) { this.response = p; return p; },
  };
  await searchCommand.execute(searchInter);
  const selectInter = {
    client,
    guildId,
    channelId: tcB.id,
    user: { id: 'u1' },
    member: { id: 'u1', voice: { channelId: vcId, channel: { id: vcId, members: [] } } },
    values: ['0'],
    async deferUpdate() {},
    async editReply(p) { this.response = p; return p; },
    async reply(p) { this.response = p; return p; },
  };
  await searchSelectHandler.execute(selectInter, client, ['search-req-1']);
  assert.equal(tcB.messages.cache.size, 1, 'Only 1 panel should exist in channel B after /search select');
  assert.equal(tcB.deletedIds.includes(panelInBId), true);

  // 6. Concurrent sendOrReplace calls (e.g. racing /play + trackStart) are serialized and never spawn duplicate panels
  const raceChannel = makeChannel('333333333333333399');
  const origSend = raceChannel.send.bind(raceChannel);
  raceChannel.send = async (payload) => {
    await new Promise((r) => setTimeout(r, 15));
    return origSend(payload);
  };
  const raceClient = { channels: { cache: new Collection([[raceChannel.id, raceChannel]]) } };
  const raceTracker = new ControlPanelTracker();
  const racePlayer = {
    guildId: 'g-race',
    textChannelId: raceChannel.id,
    volume: 60,
    repeatMode: 'off',
    paused: false,
    position: 0,
    stay247: true,
    queue: { current: makeTrack('Race Track'), tracks: [] },
  };

  await Promise.all([
    raceTracker.sendOrReplace(raceClient, racePlayer),
    raceTracker.sendOrReplace(raceClient, racePlayer),
    raceTracker.sendOrReplace(raceClient, racePlayer),
  ]);
  assert.equal(raceChannel.sentPayloads.length, 1, 'Serialized concurrent sends must send only 1 panel and edit in place');
  assert.equal(raceChannel.messages.cache.size, 1);
  assert.equal(raceChannel.editedIds.length, 2);

  // 7. Old panel delete error (10008 / 50013) is ignored cleanly when reposting
  const errChannel = makeChannel('333333333333333398');
  const firstErrMsg = await errChannel.send({ flags: MessageFlags.IsComponentsV2 });
  firstErrMsg.delete = async () => {
    const err = new Error('Missing Permissions');
    err.code = 50013;
    throw err;
  };
  errChannel.lastMessageId = 'newer-msg';
  const errTracker = new ControlPanelTracker();
  errTracker.set('g-err', errChannel.id, firstErrMsg.id);
  const posted = await errTracker.sendOrReplace(
    { channels: { cache: new Collection([[errChannel.id, errChannel]]) } },
    { guildId: 'g-err', textChannelId: errChannel.id, volume: 60, queue: { current: makeTrack('After 50013'), tracks: [] } },
  );
  assert.ok(posted?.id && posted.id !== firstErrMsg.id);
  assert.equal(errTracker.get('g-err').messageId, posted.id);

  await music.shutdown();
  assert.equal(music.panels.hasAutoTick(guildId), false);
});

test('v4.3.3 | retireMessage keeps tracking Idle panel on queueEnd & /stop so next /play edits in place, or replaces when chat moved on', async (t) => {
  const db = new MemoryStorage();
  const guildId = '111111111111111301';
  const vcId = '222222222222222301';
  const tcA = makeChannel('333333333333333301');
  const tcB = makeChannel('333333333333333302');

  await updateGuildMusicConfig(db, guildId, {
    stay247: { enabled: true, voiceChannelId: vcId, textChannelId: tcA.id },
    defaultVolume: 65,
  });

  const healthyNode = {
    id: 'n1',
    connected: true,
    info: { version: '4.2.1' },
    sessionId: 'sess-433',
    search: async ({ query }) => ({ loadType: 'search', tracks: [makeTrack(query)] }),
  };

  let createdPlayer;
  const ll = Object.assign(new EventEmitter(), {
    initiated: true,
    useable: true,
    players: new Map(),
    getPlayer: (id) => ll.players.get(id) ?? null,
    createPlayer: (opts) => {
      const store = new Map();
      createdPlayer = {
        ...opts,
        node: healthyNode,
        voice: { endpoint: 'ep', token: 'tok', sessionId: 'sid', channelId: opts.voiceChannelId },
        playing: false,
        paused: false,
        repeatMode: 'off',
        position: 0,
        setData: (k, v) => store.set(k, v),
        getData: (k) => store.get(k),
        search: healthyNode.search,
        queue: {
          current: null,
          tracks: [],
          async add(tr) {
            if (Array.isArray(tr)) this.tracks.push(...tr);
            else this.tracks.push(tr);
          },
        },
        connect: async () => {},
        play: async () => {
          const next = createdPlayer.queue.tracks.shift();
          createdPlayer.queue.current = next;
          createdPlayer.playing = true;
          ll.emit('trackStart', createdPlayer, next);
        },
        stopPlaying: async () => {
          createdPlayer.queue.current = null;
          createdPlayer.queue.tracks = [];
          createdPlayer.playing = false;
        },
        destroy: async () => { ll.players.delete(opts.guildId); },
      };
      ll.players.set(opts.guildId, createdPlayer);
      return createdPlayer;
    },
    nodeManager: Object.assign(new EventEmitter(), {
      nodes: new Map([['n1', healthyNode]]),
      leastUsedNodes: () => [healthyNode],
      disconnectAll: async () => {},
    }),
  });

  const guild = {
    id: guildId,
    channels: { cache: new Collection([[vcId, { id: vcId, members: new Collection() }], [tcA.id, tcA], [tcB.id, tcB]]) },
  };
  const client = {
    db,
    user: { id: 'bot-433' },
    guilds: { cache: new Collection([[guildId, guild]]) },
    channels: { cache: new Collection([[tcA.id, tcA], [tcB.id, tcB]]) },
  };
  const music = client.music = new MusicManager(client, {
    nodes: [{ id: 'n1', host: 'x', authorization: 'y' }],
    lavalinkFactory: () => ll,
  });
  music.lavalink = ll;
  music.attachListeners();

  const makeMember = () => ({
    id: 'u1',
    voice: { channelId: vcId, channel: { id: vcId, members: [{ user: { bot: false } }] } },
    roles: { cache: new Set() },
    permissions: { has: () => true },
  });

  const runPlay = async (query, channelId = tcA.id) => {
    const inter = {
      client,
      guildId,
      guild,
      channelId,
      commandName: 'play',
      user: { id: 'u1' },
      member: makeMember(),
      options: { getString: (name) => (name === 'query' ? query : null) },
      deferred: false,
      async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
      async editReply(p) { this.response = p; return p; },
    };
    await playCommand.execute(inter);
    await flush();
    await flush();
    return inter;
  };

  // 1. Start playback -> posts 1 Now Playing panel and starts 15s auto-tick
  await runPlay('First Song', tcA.id);
  assert.equal(tcA.sentPayloads.length, 1);
  const panelId = tcA.sentPayloads[0].id;
  assert.equal(music.panels.hasAutoTick(guildId), true);

  // 2. queueEnd retires panel to Idle, stops auto-tick, and RETAINS tracking reference
  createdPlayer.queue.current = null;
  createdPlayer.playing = false;
  ll.emit('queueEnd', createdPlayer);
  await flush();
  await flush();
  assert.equal(music.panels.hasAutoTick(guildId), false);
  const retiredAfterQueueEnd = music.panels.get(guildId);
  assert.equal(retiredAfterQueueEnd?.channelId, tcA.id);
  assert.equal(retiredAfterQueueEnd?.messageId, panelId);
  assert.equal(retiredAfterQueueEnd?.idle, true);
  assert.ok(retiredAfterQueueEnd?.message);
  assert.match(extractV2Text(tcA.messages.cache.get(panelId).lastPayload), /Music Player · Idle/);

  // 3. Next /play when NO ONE chatted edits that EXACT Idle message in place (zero duplicates, zero deletes)
  await runPlay('Second Song', tcA.id);
  assert.equal(tcA.sentPayloads.length, 1, 'Must edit Idle panel in place when still newest');
  assert.equal(tcA.deletedIds.length, 0);
  assert.equal(music.panels.get(guildId)?.messageId, panelId);
  assert.equal(music.panels.get(guildId)?.idle, undefined);
  assert.match(extractV2Text(tcA.messages.cache.get(panelId).lastPayload), /Second Song/);

  // 4. /stop (24/7 mode) retires panel to Idle, stops auto-tick, and retains tracking reference
  const stopInter = {
    client,
    guildId,
    guild,
    channelId: tcA.id,
    commandName: 'stop',
    user: { id: 'u1' },
    member: makeMember(),
    deferred: false,
    async deferReply(opts) { this.deferred = true; this.deferFlags = opts?.flags; },
    async editReply(p) { this.response = p; return p; },
  };
  await stopCommand.execute(stopInter);
  await flush();
  assert.equal(music.panels.hasAutoTick(guildId), false);
  assert.equal(music.panels.get(guildId)?.messageId, panelId);
  assert.equal(music.panels.get(guildId)?.idle, true);
  assert.match(extractV2Text(tcA.messages.cache.get(panelId).lastPayload), /Music Player · Idle/);

  // 5. Next /play right after /stop edits that exact Idle panel in place again
  await runPlay('Third Song', tcA.id);
  assert.equal(tcA.sentPayloads.length, 1);
  assert.equal(tcA.deletedIds.length, 0);
  assert.match(extractV2Text(tcA.messages.cache.get(panelId).lastPayload), /Third Song/);

  // 6. Panel becomes Idle, then another user chats -> next /play DELETES old Idle panel and posts fresh panel at bottom
  createdPlayer.queue.current = null;
  createdPlayer.playing = false;
  ll.emit('queueEnd', createdPlayer);
  await flush();
  await flush();
  assert.equal(music.panels.get(guildId)?.idle, true);

  tcA.lastMessageId = 'user-msg-after-idle';
  await runPlay('Fourth Song', tcA.id);
  assert.equal(tcA.deletedIds.length, 1);
  assert.equal(tcA.deletedIds[0], panelId);
  assert.equal(tcA.sentPayloads.length, 2);
  assert.equal(tcA.messages.cache.size, 1, 'Only 1 panel total should remain in channel A');
  const secondPanelId = tcA.sentPayloads[1].id;
  assert.equal(music.panels.get(guildId)?.messageId, secondPanelId);
  assert.match(extractV2Text(tcA.messages.cache.get(secondPanelId).lastPayload), /Fourth Song/);

  // 7. If Discord message was actually deleted (10008), retireMessage removes the dead entry from the tracker
  const deadPanel = music.panels.get(guildId);
  tcA.messages.cache.delete(secondPanelId);
  await music.panels.retireMessage(client, guildId, deadPanel, { disableOnly: true, player: createdPlayer });
  assert.equal(music.panels.get(guildId), null);

  await music.shutdown();
});

test('v4.3.3 | fetchLatestMessage fixes stale VC channel.lastMessageId and adopts existing bot V2 music panel after restart', async () => {
  const botId = 'bot-user-999';
  const guildId = '111111111111111399';
  const vcChatId = '333333333333333399';

  // Helper to build a VC text channel mock that supports messages.fetch({ limit: 1 })
  // AND can hold a deliberately stale channel.lastMessageId.
  function makeVcTextChannel(id) {
    const ordered = [];
    const byId = new Map();
    let seq = 0;
    const channel = {
      id,
      lastMessageId: null,
      sentPayloads: [],
      deletedIds: [],
      editedIds: [],
      pushExternalMessage(msg) {
        ordered.push(msg);
        byId.set(msg.id, msg);
        return msg;
      },
      async send(payload) {
        const msgId = `${id}-bot-${++seq}`;
        const msg = {
          id: msgId,
          author: { id: botId },
          flags: payload.flags ?? MessageFlags.IsComponentsV2,
          components: payload.components ?? [],
          lastPayload: payload,
          edits: [],
          async edit(editPayload) {
            this.lastPayload = editPayload;
            this.components = editPayload.components ?? this.components;
            this.edits.push(editPayload);
            channel.editedIds.push(msgId);
            return this;
          },
          async delete() {
            channel.deletedIds.push(msgId);
            byId.delete(msgId);
            const idx = ordered.findIndex((m) => m.id === msgId);
            if (idx >= 0) ordered.splice(idx, 1);
          },
        };
        ordered.push(msg);
        byId.set(msgId, msg);
        channel.lastMessageId = msgId;
        channel.sentPayloads.push({ id: msgId, payload });
        return msg;
      },
      messages: {
        cache: byId,
        async fetch(arg) {
          if (arg && typeof arg === 'object' && arg.limit === 1) {
            const col = new Collection();
            const newest = ordered[ordered.length - 1];
            if (newest) col.set(newest.id, newest);
            return col;
          }
          const found = byId.get(arg);
          if (!found) {
            const err = new Error('Unknown Message');
            err.code = 10008;
            throw err;
          }
          return found;
        },
      },
    };
    return channel;
  }

  const vcChat = makeVcTextChannel(vcChatId);
  const client = {
    user: { id: botId },
    channels: { cache: new Collection([[vcChatId, vcChat]]) },
  };
  const player = {
    guildId,
    textChannelId: vcChatId,
    volume: 60,
    repeatMode: 'off',
    paused: false,
    position: 0,
    queue: { current: makeTrack('Track Alpha'), tracks: [] },
  };

  // 1. Stale channel.lastMessageId still points to the bot's panel, but messages.fetch({ limit: 1 })
  //    returns a newer user chat message -> tracker deletes old panel and posts a fresh one at the bottom.
  const tracker = new ControlPanelTracker();
  const firstPanel = await tracker.sendOrReplace(client, player);
  assert.equal(vcChat.sentPayloads.length, 1);
  assert.equal(vcChat.lastMessageId, firstPanel.id);

  // User sends a message in VC text chat, but Discord leaves channel.lastMessageId stale on firstPanel.id!
  vcChat.pushExternalMessage({
    id: 'user-vc-chat-1',
    author: { id: 'human-1' },
    flags: 0,
    content: 'hey nice song',
    components: [],
  });
  assert.equal(vcChat.lastMessageId, firstPanel.id, 'channel.lastMessageId is intentionally stale');

  const latestCheck = await fetchLatestMessage(vcChat);
  assert.equal(latestCheck.id, 'user-vc-chat-1');

  player.queue.current = makeTrack('Track Beta');
  const secondPanel = await tracker.sendOrReplace(client, player);
  assert.notEqual(secondPanel.id, firstPanel.id);
  assert.deepEqual(vcChat.deletedIds, [firstPanel.id], 'Old panel must be deleted when fetch({ limit: 1 }) sees newer user chat');
  assert.equal(vcChat.sentPayloads.length, 2);

  // 2. Post-restart adoption: brand-new ControlPanelTracker (empty map) with stale channel.lastMessageId=null
  //    fetches latest message -> sees our bot's V2 music panel -> adopts and edits it in place (no duplicate!).
  await tracker.retirePanel(client, guildId, { disableOnly: true, player });
  assert.match(extractV2Text(secondPanel.lastPayload), /Music Player · Idle/);

  vcChat.lastMessageId = null; // stale/missing after restart
  const postRestartTracker = new ControlPanelTracker();
  assert.equal(postRestartTracker.get(guildId), null);
  assert.equal(isBotMusicPanelMessage(secondPanel, botId), true);

  player.queue.current = makeTrack('Track Gamma');
  const adopted = await postRestartTracker.sendOrReplace(client, player);
  assert.equal(adopted.id, secondPanel.id, 'Post-restart tracker must adopt and edit the bot V2 music panel in place');
  assert.equal(vcChat.sentPayloads.length, 2, 'Must NOT post a duplicate panel underneath the existing bot panel');
  assert.equal(postRestartTracker.get(guildId)?.messageId, secondPanel.id);
  assert.match(extractV2Text(secondPanel.lastPayload), /Track Gamma/);

  // 3. Do NOT adopt messages from another bot/user or non-music-panel bot messages
  const otherBotPanel = { ...secondPanel, id: 'other-bot-panel', author: { id: 'another-bot' } };
  assert.equal(isBotMusicPanelMessage(otherBotPanel, botId), false);
  const nonPanelBotMsg = {
    id: 'bot-notice-1',
    author: { id: botId },
    flags: MessageFlags.IsComponentsV2,
    components: [],
    edit: async () => {},
  };
  assert.equal(isBotMusicPanelMessage(nonPanelBotMsg, botId), false);

  // 4. fetchLatestMessage falls back safely to channel.lastMessageId when fetch fails with 50013 Missing Permissions
  const deniedChannel = {
    id: 'denied-ch',
    lastMessageId: 'fallback-msg-id',
    messages: {
      async fetch() {
        const err = new Error('Missing Permissions');
        err.code = 50013;
        throw err;
      },
    },
  };
  assert.deepEqual(await fetchLatestMessage(deniedChannel), { id: 'fallback-msg-id', message: null });
});
