import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, InteractionContextType, MessageFlags, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { createValorantApi } from '../src/services/valorantApi.js';
import { valorantEnv } from '../src/config/env.js';
import { validCrosshair } from '../src/services/crosshairService.js';
import { configureTemp, controlTemp, restoreTempVcs, tempModal } from '../src/services/tempVcService.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getJoinToCreateChannelsKey, getJoinToCreateConfigKey, getRankLinkKey, getUserLevelKey } from '../src/utils/database/keys.js';
import { MusicManager } from '../src/music/musicManager.js';
import { isPrefixRestrictedCommand } from '../src/config/commands/prefixRestrictions.js';
import { loadCommands } from '../src/handlers/loaders/commandLoader.js';
import interactionCreate from '../src/events/interactionCreate.js';
import voice from '../src/events/voiceStateUpdate.js';
import { extractV2Text, validateV2Components } from '../src/utils/componentsV2.js';
import confirm from '../src/interactions/buttons/serveraudit/confirm.js';
import ranklink from '../src/commands/valorant/ranklink.js';
import valostats from '../src/commands/valorant/valostats.js';
import crosshair from '../src/commands/valorant/crosshair.js';
import leaderboard from '../src/commands/Core/leaderboard.js';
import audit from '../src/commands/Utility/serveraudit.js';
import verify from '../src/commands/Verification/verify.js';

delete process.env.HENRIK_API_KEY;
delete process.env.VALO_DEFAULT_REGION;
delete process.env.OWNER_IDS;
delete process.env.OWNER_ID;
process.env.MAINTENANCE_MODE = '0';

const profile = { name: 'Two Words', tag: 'PH', puuid: 'p' };
const flush = () => new Promise(resolve => setImmediate(resolve));
const perms = (...bits) => new PermissionsBitField(bits);

function fixture() {
  const me = { id: 'bot', permissions: perms(P.Administrator), roles: { highest: { position: 8 } } };
  const guild = {
    id: 'guild', members: { me }, channels: { cache: new Collection() },
    roles: { cache: new Collection(), everyone: { id: 'guild' } },
  };
  const client = { db: new MemoryStorage(), guilds: { cache: new Collection([[guild.id, guild]]) }, user: me };
  const member = {
    id: 'caller', user: { id: 'caller', bot: false }, displayName: 'Caller',
    roles: { cache: new Collection(), add: mock.fn(), remove: mock.fn() },
  };
  const interaction = (sub, args = {}, permissions = perms()) => ({
    guild, guildId: guild.id, client, user: member.user, member, memberPermissions: permissions, id: 'interaction',
    options: {
      getSubcommand: () => sub, getString: k => args[k] ?? null, getFocused: () => args.query ?? '',
      getInteger: k => args[k] ?? null, getChannel: k => args[k] ?? null,
    },
    async deferReply(payload) { this.deferred = true; this.flags = payload?.flags; },
    async deferUpdate() { this.deferred = true; },
    async reply(payload) { this.flags = payload.flags; return payload; },
    async editReply(payload) { return payload; },
  });
  return { guild, client, member, interaction };
}

test('HenrikDev authenticates encoded paths, coalesces requests and expires account/MMR and matches independently', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const fetch = t.mock.method(globalThis, 'fetch', async url => Response.json({ data: url.includes('/stored-matches/') ? [] : profile }));
  const api = createValorantApi({ key: 'mock' });
  await Promise.all([api.account(profile), api.account(profile), api.mmr(profile), api.matches(profile)]);
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), [
    'https://api.henrikdev.xyz/valorant/v2/account/Two%20Words/PH',
    'https://api.henrikdev.xyz/valorant/v3/mmr/ap/pc/Two%20Words/PH',
    'https://api.henrikdev.xyz/valorant/v1/by-puuid/stored-matches/ap/p?size=5',
  ]);
  for (const { arguments: [, options] } of fetch.mock.calls) {
    assert.equal(options.headers.Authorization, 'mock');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
  }
  t.mock.timers.tick(180_000);
  await Promise.all([api.account(profile), api.mmr(profile), api.matches(profile)]);
  assert.equal(fetch.mock.callCount(), 4);
  t.mock.timers.tick(420_000);
  await Promise.all([api.account(profile), api.mmr(profile)]);
  assert.equal(fetch.mock.callCount(), 6);
});

test('HenrikDev escapes each Riot ID segment independently and command errors stay private', async () => {
  const { client, interaction } = fixture();
  const urls = [];
  const api = client.valorantApi = createValorantApi({ key: 'test', fetchImpl: async url => {
    urls.push(url);
    return new Response(null, { status: 404 });
  } });
  const input = { name: '雪 A#/', tag: 'é /#' };
  for (const request of [api.account, api.mmr]) await assert.rejects(request(input), /No VALORANT/);
  for (const url of urls) assert.ok(url.endsWith('/%E9%9B%AA%20A%23%2F/%C3%A9%20%2F%23'));
  for (const command of [valostats, ranklink]) {
    const i = interaction('link', { riot_id: '雪 Cloud#日本' });
    assert.match((await command.execute(i)).content, /No VALORANT/);
    assert.equal(i.flags, MessageFlags.Ephemeral);
    assert.ok(urls.at(-1).endsWith('/%E9%9B%AA%20Cloud/%E6%97%A5%E6%9C%AC'));
  }
});

test('Concurrent HenrikDev 429s respect Retry-After and cannot shorten an existing cooldown', async t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const headers of [{ 'Retry-After': '90' }, { 'Retry-After': new Date(now + 90000).toUTCString() },
    { 'X-Ratelimit-Reset': String(now + 90000) }, { 'X-Ratelimit-Reset': String(now / 1000 + 90) }]) {
    t.mock.timers.setTime(now);
    const responses = [new Response(null, { status: 429, headers }),
      new Response(null, { status: 429, headers: { 'X-Ratelimit-Reset': '2' } }), Response.json({ data: profile })];
    const api = createValorantApi({ key: 'test', fetchImpl: async () => responses.shift() });
    await Promise.all([assert.rejects(api.account(profile), /90s/), assert.rejects(api.mmr(profile), /90s/)]);
    t.mock.timers.tick(89000);
    await assert.rejects(api.account(profile), /1s/);
    t.mock.timers.tick(1000);
    assert.deepEqual(await api.account(profile), profile);
  }
});

test('HenrikDev reserves headroom under the free quota and serves cached profiles during cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const fetchImpl = mock.fn(async () => Response.json({ data: profile }));
  const api = createValorantApi({ key: 'mock', fetchImpl });
  for (let j = 0; j < 24; j++) await api.account({ ...profile, name: 'Player' + j });
  await assert.rejects(api.account(profile), /rate limit/);
  await api.account({ ...profile, name: 'Player0' });
  assert.equal(fetchImpl.mock.callCount(), 24);
  t.mock.timers.tick(60_000);
  await api.account(profile);
  assert.equal(fetchImpl.mock.callCount(), 25);
});

test('HenrikDev rejects oversized streams, invalid PNG, 404 and 5xx, and honors 429 reset', async () => {
  const responses = [
    new Response(new Uint8Array(262145)),
    new Response('', { headers: { 'Content-Length': '262145', 'Content-Type': 'image/png' } }),
    new Response('oops'), new Response(null, { status: 404 }), new Response(null, { status: 503 }),
    new Response(null, { status: 429, headers: { 'X-Ratelimit-Reset': '17' } }),
  ];
  const api = createValorantApi({ key: 'mock', fetchImpl: async () => responses.shift() });
  await assert.rejects(api.account(profile), /too large/);
  await assert.rejects(api.preview('0;P;c;1'), /too large/);
  await assert.rejects(api.preview('0;P;c;1'), /Preview/);
  await assert.rejects(api.account(profile), /No VALORANT/);
  await assert.rejects(api.account(profile), /temporarily unavailable/);
  await assert.rejects(api.account(profile), /17s/);
  await assert.rejects(api.mmr(profile), /rate limit/);
});

test('HenrikDev aborts after six seconds and commands degrade privately without a key', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = createValorantApi({ key: 'mock', fetchImpl: (_, { signal }) =>
    new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) });
  const request = assert.rejects(api.account(profile), /timed out/);
  t.mock.timers.tick(6000);
  await request;
  assert.equal(valorantEnv().region, 'ap');
  const { interaction } = fixture();
  for (const command of [valostats, ranklink]) {
    const i = interaction('sync');
    assert.match((await command.execute(i)).content, /HENRIK_API_KEY/);
    assert.equal(i.flags, MessageFlags.Ephemeral);
  }
});

test('Linked stats, hierarchy guards, fresh role sync and persistent 15 minute cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { guild, client, member, interaction } = fixture();
  let rank = 'Gold 2';
  const matches = Array.from({ length: 5 }, (_, j) => ({
    meta: { map: { name: 'Ascent' } },
    stats: { puuid: 'p', team: 'Red', character: { name: 'Jett' }, kills: 4, deaths: 2, assists: 1 },
    teams: { red: j < 3 ? 13 : 9, blue: j < 3 ? 9 : 13 },
  }));
  client.valorantApi = createValorantApi({ key: 'mock', fetchImpl: async url => {
    if (url.includes('/account/')) return Response.json({ data: { ...profile, account_level: 55 } });
    if (url.includes('/stored-matches/')) return Response.json({ data: matches });
    return Response.json({ data: { current: { tier: { name: rank }, rr: 45 }, peak: { tier: { name: 'Diamond 1' } } } });
  } });
  const key = getRankLinkKey(guild.id, member.id);
  const link = () => ranklink.execute(interaction('link', { riot_id: 'Two Words#PH', region: 'na', platform: 'console' }));
  const sync = async () => (await ranklink.execute(interaction('sync'))).content;
  assert.match((await valostats.execute(interaction())).content, /link first/);
  await link();
  assert.deepEqual(await client.db.get(key), {
    ...profile, region: 'na', platform: 'console', lastRank: rank, lastRR: 45, peakRank: 'Diamond 1', updatedAt: 1000,
  });
  assert.match((await ranklink.execute(interaction('view'))).content, /Two Words#PH/);
  const statsPayload = await valostats.execute(interaction());
  assert.equal(statsPayload.flags, MessageFlags.IsComponentsV2);
  assert.match(extractV2Text(statsPayload), /Level 55.*Gold 2.*45 RR.*Diamond 1.*3W 2L.*20\/10\/5/s);
  rank = 'Platinum 1';
  guild.roles.cache.set('target', { id: 'target', name: 'Platinum', position: 8 });
  member.roles.cache.set('old', { id: 'old', name: 'Gold', position: 1 });
  assert.match(await sync(), /hierarchy/);
  assert.equal(member.roles.add.mock.callCount(), 0);
  assert.equal(member.roles.remove.mock.callCount(), 0);
  guild.roles.cache.get('target').position = 3;
  const results = await Promise.all([sync(), sync()]);
  assert.match(results[0], /Synced/);
  assert.match(results[1], /cooldown/);
  assert.equal(member.roles.add.mock.calls[0].arguments[0], 'target');
  assert.equal(member.roles.remove.mock.calls[0].arguments[0], 'old');
  assert.equal((await client.db.get(key)).lastRank, rank);
  await ranklink.execute(interaction('unlink'));
  assert.equal(await client.db.get(key), null);
  await link();
  t.mock.timers.tick(899_999);
  assert.match(await sync(), /cooldown/);
  t.mock.timers.tick(1);
  assert.match(await sync(), /Synced/);
});

test('Crosshair profiles enforce caps atomically, separate scopes and restrict shared writes', async () => {
  const { interaction, client } = fixture();
  for (const invalid of ['0;P', '0;P;x;!', 'wrong', '0;P;x;1\n', '0;P;' + 'c;1;'.repeat(80)]) {
    assert.equal(validCrosshair(invalid), false);
  }
  const code = '0;s;1;P;c;1;0t;2;0o;1.5';
  assert.ok(validCrosshair(code));
  const admin = perms(P.ManageGuild);
  const save = (scope, j, p) => crosshair.execute(interaction('save', { scope, name: 'dot' + j, code }, p));
  assert.match((await save('server', 0)).content, /Manage Server/);
  for (const [scope, cap] of [['personal', 15], ['server', 40]]) {
    const results = await Promise.all(Array.from({ length: cap + 1 }, (_, j) => save(scope, j, admin)));
    assert.equal(results.filter(r => r.content.includes('Saved')).length, cap);
    assert.match(results.at(-1).content, /full/);
    assert.match((await save(scope, 0, admin)).content, /Saved/);
  }
  assert.equal((await crosshair.autocomplete(interaction('get'))).length, 25);
  const args = { name: 'server:dot0' };
  assert.match((await crosshair.execute(interaction('delete', args))).content, /Manage Server/);
  client.valorantApi = createValorantApi({ key: 'mock', fetchImpl: async () => new Response('bad') });
  const result = await crosshair.execute(interaction('get', args));
  assert.equal(result.flags, MessageFlags.IsComponentsV2);
  assert.equal('content' in result || 'embeds' in result, false);
  validateV2Components(result.components);
  assert.ok(extractV2Text(result).includes('```\n' + code));
  assert.equal(result.files, undefined);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const bodies = [Buffer.from('not an image'), png.subarray(0, 40), png];
  client.valorantApi = createValorantApi({ key: 'mock', fetchImpl: async () =>
    new Response(bodies.shift(), { headers: { 'Content-Type': 'image/png' } }) });
  for (let j = 0; j < 2; j++) assert.equal((await crosshair.execute(interaction('get', args))).files, undefined);
  const withPreview = await crosshair.execute(interaction('get', args));
  assert.equal(withPreview.flags, MessageFlags.IsComponentsV2);
  assert.equal(withPreview.files[0].name, 'crosshair.png');
  const denied = interaction('get', args);
  denied.editReply = async payload => {
    if (payload.files) throw Object.assign(new Error('Cannot attach files'), { code: 50013 });
    return payload;
  };
  assert.deepEqual(JSON.parse(JSON.stringify(await crosshair.execute(denied))), JSON.parse(JSON.stringify(result)));
  client.valorantApi = createValorantApi({ key: '' });
  assert.deepEqual(JSON.parse(JSON.stringify(await crosshair.execute(interaction('get', args)))), JSON.parse(JSON.stringify(result)));
  assert.match((await crosshair.execute(interaction('delete', args, admin))).content, /Deleted/);
});

function checkComponents(payload) {
  if (payload.custom_id) assert.ok(payload.custom_id.length <= 100);
  if (payload.label) assert.ok(payload.label.length <= 45);
  for (const c of payload.components ?? []) checkComponents(c);
}

test('Temp rooms coexist with music, guard claims, debounce departures and clean only tracked empty rooms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, guild, member, interaction } = fixture();
  const lobby = { id: 'lobby', type: ChannelType.GuildVoice };
  const room = { id: 'room', type: ChannelType.GuildVoice, send: mock.fn(), delete: mock.fn(async () => {}),
    members: new Collection(), setUserLimit: mock.fn() };
  guild.channels.cache.set(lobby.id, lobby);
  guild.channels.create = mock.fn(async () => {
    guild.channels.cache.set(room.id, room);
    return room;
  });
  const player = { voiceChannelId: 'lobby' };
  client.music = { getPlayer: () => player, updateVoiceIdle: mock.fn(), handleBotDisconnect: mock.fn() };
  const setup = p => configureTemp(interaction('setup', { lobby_channel: lobby, name_template: '{user} team' }, p), 'setup');
  assert.match(await setup(perms()), /Manage Server/);
  await setup(perms(P.ManageGuild));
  member.voice = { channelId: 'lobby', setChannel: mock.fn(async channel => {
    member.voice.channelId = channel.id;
    channel.members.set(member.id, member);
  }) };
  const move = (from, to, who = member) => voice.execute({ guild, channelId: from, member: who },
    { guild, id: who.id, member: who, channelId: to }, client);
  await move(null, 'lobby', { id: 'other', user: { bot: true } });
  assert.equal(guild.channels.create.mock.callCount(), 0);
  await move(null, 'lobby');
  assert.equal(guild.channels.create.mock.calls[0].arguments[0].name, 'Caller team');
  assert.equal(member.voice.setChannel.mock.callCount(), 1);
  assert.equal(client.music.updateVoiceIdle.mock.callCount(), 1);
  checkComponents(room.send.mock.calls[0].arguments[0]);
  for (const action of ['limit', 'rename']) checkComponents(tempModal(action, 'room'));
  const next = interaction();
  next.user = { id: 'next' };
  room.members.set('next', next);
  assert.match((await controlTemp(next, 'claim', 'room')).content, /still here/);
  assert.match((await controlTemp(next, 'limit', 'room', '2')).content, /Only/);
  room.members.delete(member.id);
  await move('room', null);
  await controlTemp(next, 'claim', 'room');
  await controlTemp(next, 'limit', 'room', '2');
  assert.equal(room.setUserLimit.mock.calls[0].arguments[0], 2);
  const key = getJoinToCreateChannelsKey(guild.id);
  assert.equal((await client.db.get(key)).room.ownerId, 'next');
  room.members.clear();
  await move('room', null);
  t.mock.timers.tick(4999);
  await flush();
  assert.equal(room.delete.mock.callCount(), 0);
  room.members.set(member.id, member);
  await move(null, 'room');
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(room.delete.mock.callCount(), 0);
  room.members.clear();
  await move('room', null);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(room.delete.mock.callCount(), 1);
  assert.deepEqual(await client.db.get(key), {});
  await client.db.set(key, { room: { ownerId: 'next' } });
  await restoreTempVcs(client);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(room.delete.mock.callCount(), 2);
  await move('lobby', null, { id: 'bot', user: { bot: true } });
  assert.equal(client.music.handleBotDisconnect.mock.callCount(), 1);
  member.voice.channelId = lobby.id;
  await client.db.set(key, Object.fromEntries(Array.from({ length: 25 }, (_, j) => [j, { ownerId: 'x' }])));
  await move(null, 'lobby');
  assert.equal(guild.channels.create.mock.callCount(), 1);
});

test('Startup distinguishes deleted, inaccessible, occupied and uncached temporary rooms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guild, client } = fixture();
  const key = getJoinToCreateChannelsKey(guild.id);
  const rooms = ['gone', 'hidden', 'occupied', 'denied', 'empty', 'removed'];
  await client.db.set(key, Object.fromEntries(rooms.map(id => [id, { ownerId: 'owner' }])));
  const deleted = [];
  guild.voiceStates = { cache: new Map([['bot', { channelId: 'occupied' }]]) };
  guild.channels.fetch = async id => {
    if (id === 'gone' || id === 'hidden') throw { code: id === 'gone' ? 10003 : 50001, message: id };
    return { id, guild, type: ChannelType.GuildVoice, members: new Map(), async delete() {
      deleted.push(id);
      if (id !== 'empty') throw { code: id === 'removed' ? 10003 : 50013, message: id };
    } };
  };
  await restoreTempVcs(client);
  t.mock.timers.tick(5000);
  await flush();
  assert.deepEqual(deleted, ['denied', 'empty', 'removed']);
  assert.deepEqual(Object.keys(await client.db.get(key)), ['hidden', 'occupied', 'denied']);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(deleted.length, 3);
});

test('Rejoin during cleanup cancels the in-flight delete and restarts the full grace period', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guild, client, member } = fixture();
  const room = { id: 'temp', members: new Map(), type: ChannelType.GuildVoice, delete: mock.fn(async () => {}) };
  guild.channels.cache.set(room.id, room);
  await client.db.set(getJoinToCreateChannelsKey(guild.id), { temp: { ownerId: member.id } });
  await restoreTempVcs(client);
  let resume;
  t.mock.method(client.db, 'get').mock.mockImplementationOnce(() => new Promise(resolve => {
    resume = () => resolve({ temp: { ownerId: member.id } });
  }));
  t.mock.timers.tick(5000);
  await flush();
  const move = (from, to) => voice.execute({ channelId: from }, { guild, member, channelId: to }, client);
  const moves = [move(null, 'temp'), move('temp', null)];
  resume();
  await Promise.all(moves);
  assert.equal(room.delete.mock.callCount(), 0);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(room.delete.mock.callCount(), 1);
});

test('Transient storage failures during departure and after deletion do not orphan or double-delete rooms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guild, client, member } = fixture();
  const key = getJoinToCreateChannelsKey(guild.id);
  await client.db.set(key, { temp: { ownerId: member.id } });
  const room = { id: 'temp', members: new Map(), type: ChannelType.GuildVoice, delete: mock.fn(async () => {}) };
  guild.channels.cache.set(room.id, room);
  const offline = async () => { throw new Error('storage offline'); };
  t.mock.method(client.db, 'get').mock.mockImplementationOnce(offline);
  t.mock.method(client.db, 'set').mock.mockImplementationOnce(offline);
  await assert.rejects(voice.execute({ channelId: 'temp' }, { guild, member, channelId: null }, client), /offline/);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(room.delete.mock.callCount(), 1);
  assert.ok((await client.db.get(key)).temp);
  t.mock.timers.tick(5000);
  await flush();
  assert.deepEqual(await client.db.get(key), {});
  assert.equal(room.delete.mock.callCount(), 1);
});

test('Rapid lobby re-entry creates once even before the gateway confirms the move', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guild, member, client } = fixture();
  await client.db.set(getJoinToCreateConfigKey(guild.id), { lobbyId: 'lobby', template: '{user}' });
  member.voice = { channelId: 'lobby', setChannel: mock.fn() };
  guild.channels.create = mock.fn(async () => ({ id: 'new', send: mock.fn() }));
  const move = (from, to) => voice.execute({ channelId: from }, { guild, member, channelId: to }, client);
  await Promise.all([move(null, 'lobby'), move('lobby', null), move(null, 'lobby')]);
  assert.equal(guild.channels.create.mock.callCount(), 1);
  assert.equal(member.voice.setChannel.mock.callCount(), 1);
  await move('lobby', 'new');
});

test('Music holds the temp room through an idle config outage, then disconnects and cleans up once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guild, client, member } = fixture();
  const bot = { id: client.user.id, user: { bot: true } };
  const room = { id: 'music-room', guild, client, members: new Map([[bot.id, bot]]),
    type: ChannelType.GuildVoice, delete: mock.fn(async () => {}) };
  guild.channels.cache.set(room.id, room);
  await client.db.set(getJoinToCreateChannelsKey(guild.id), { [room.id]: { ownerId: member.id } });
  const music = client.music = new MusicManager(client, { nodes: [], idleTimeoutMs: 6000 });
  const player = { guildId: guild.id, voiceChannelId: room.id, playing: true, destroy: mock.fn(async () => {
    music.cleanupPlayer(player);
  }) };
  music.getPlayer = () => player;
  const leave = who => voice.execute({ channelId: room.id, member: who },
    { channelId: null, guild, id: who.id, member: who }, client);
  await leave(member);
  t.mock.method(music, 'safeGetGuildConfig').mock.mockImplementationOnce(async () => null);
  t.mock.timers.tick(6000);
  await flush();
  assert.equal(room.delete.mock.callCount(), 0);
  assert.equal(player.destroy.mock.callCount(), 0);
  assert.equal(music.idleTimers.size, 1);
  t.mock.timers.tick(6000);
  await flush();
  room.members.clear();
  await Promise.all([leave(bot), leave(bot)]);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(player.destroy.mock.callCount(), 1);
  assert.equal(music.idleTimers.size, 0);
  assert.equal(room.delete.mock.callCount(), 1);
});

test('Squad locks restore the old overwrite and cannot lift a server restriction', async () => {
  const { client, guild, member, interaction } = fixture();
  const key = getJoinToCreateChannelsKey(guild.id);
  await client.db.set(key, { room: { ownerId: member.id } });
  const everyone = { allow: perms(), deny: perms(P.Connect) };
  const edit = mock.fn();
  guild.channels.cache.set('room', {
    type: ChannelType.GuildVoice, members: new Collection([[member.id, member]]),
    permissionOverwrites: { cache: new Collection([[guild.id, everyone]]), edit },
  });
  const run = action => controlTemp(interaction(), action, 'room');
  await run('unlock');
  await run('toggle');
  assert.equal(edit.mock.callCount(), 0);
  everyone.deny = perms();
  everyone.allow = perms(P.Connect);
  await run('lock');
  await run('toggle');
  assert.deepEqual(edit.mock.calls.map(c => c.arguments[1].Connect), [false, true]);
  assert.deepEqual(await client.db.get(key), { room: { ownerId: member.id } });
});

test('Leaderboard paginates normalized guild XP, reports off-page rank and never caches failed reads', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1 });
  const { client, guild, interaction } = fixture();
  const key = getUserLevelKey(guild.id, 'caller');
  await client.db.set(key, { level: 1, total_xp: 50 });
  for (let j = 1; j <= 11; j++) await client.db.set(getUserLevelKey(guild.id, j), { level: 2, totalXp: 200 + j });
  const run = async page => extractV2Text(await leaderboard.execute(interaction('', { page })));
  const list = t.mock.method(client.db, 'list', async () => { throw new Error('storage offline'); });
  await assert.rejects(run(1), /storage offline/);
  list.mock.restore();
  const first = await run(1);
  assert.equal(first.match(/<@/g).length, 10);
  assert.match(first, /#1\*\* <@11>.*You · #12.*Level 1 · 50 XP/s);
  await client.db.set(key, { level: 3, totalXp: 400 });
  assert.match(await run(2), /2\/2.*#12\*\* <@caller>/s);
  t.mock.timers.tick(60_000);
  assert.match(await run(1), /#1\*\* <@caller>.*You · #1\*\* · Level 3 · 400 XP/s);
});

test('Private audit warns on hierarchy, detects channel permissions and confirms only previewed missing channels', async () => {
  const { guild, interaction } = fixture();
  const admin = perms(P.Administrator);
  const denied = interaction('check');
  assert.match((await audit.execute(denied)).content, /Only administrators/);
  assert.equal(denied.flags, MessageFlags.Ephemeral);
  guild.roles.cache.set('v', { name: 'Verified', position: 8 });
  guild.roles.cache.set('r', { name: 'Reward', position: 9 });
  guild.autoModerationRules = { fetch: async () => ({ size: 3 }) };
  const channels = guild.channels.cache;
  channels.set('lfg', { id: 'lfg', name: 'lfg', permissionsFor: () => perms(P.ViewChannel) });
  guild.channels.fetch = async () => channels;
  guild.channels.create = mock.fn(async opts => channels.set(opts.name, opts));
  const check = interaction('check', {}, admin);
  const result = await audit.execute(check, { leveling: { levelUpChannel: 'lfg', roleRewards: { 2: 'r' } }, birthdayRoleId: 'r' });
  assert.equal(check.flags, MessageFlags.Ephemeral);
  assert.match(result.content, /FAIL.*Verified.*too high/);
  assert.match(result.content, /Level 2 managed or too high/);
  assert.match(result.content, /Birthday managed or too high/);
  assert.match(result.content, /levelchannel.*SendMessages/);
  assert.match(result.content, /AutoMod · 3 rules/);
  const preview = await audit.execute(interaction('scaffold', {}, admin));
  checkComponents(preview);
  assert.doesNotMatch(preview.content, /#lfg/);
  assert.match(preview.content, /#mod-logs/);
  assert.equal(guild.channels.create.mock.callCount(), 0);
  const args = preview.components[0].components[0].custom_id.split(':').slice(1);
  await confirm.execute(denied, null, args);
  assert.equal(guild.channels.create.mock.callCount(), 0);
  channels.set('crosshairs', { name: 'crosshairs' });
  channels.delete('lfg');
  await Promise.all([1, 2].map(() => confirm.execute(interaction('', {}, admin), null, args)));
  const created = guild.channels.create.mock.calls.map(call => call.arguments[0]);
  assert.deepEqual(created.map(o => o.name), ['clips-and-highlights', 'music-requests', 'mod-logs']);
  assert.deepEqual(created.at(-1).permissionOverwrites[0].deny, [P.ViewChannel]);
});

test('Audit recognizes a posted verification panel, bot owner access and unavailable AutoMod counts', async t => {
  const { client, interaction, guild } = fixture();
  const channel = { id: 'verify', send: async () => ({ id: 'panel' }), permissionsFor: () => perms(P.Administrator) };
  guild.channels.cache.set(channel.id, channel);
  await verify.execute(interaction('post', { channel }, perms(P.Administrator)));
  const check = interaction('check');
  process.env.OWNER_IDS = check.user.id;
  t.after(() => { delete process.env.OWNER_IDS; });
  const result = await audit.execute(check);
  assert.match(result.content, /PASS.*\/verify <#verify>/);
  assert.match(result.content, /WARN.*AutoMod count unavailable/);
  assert.equal(check.flags, MessageFlags.Ephemeral);
  assert.equal((await client.db.get('guild:guild:config')).verification.messageId, 'panel');
});

test('Guild-only slash registry and single-response autocomplete for crosshair, valorant and play', async () => {
  const { client, interaction } = fixture();
  const commands = await loadCommands(client);
  function check(options) {
    for (const option of options ?? []) {
      assert.ok((option.choices?.length ?? 0) <= 25);
      assert.ok(option.description.length <= 100);
      check(option.options);
    }
  }
  for (const name of ['ranklink', 'valostats', 'tempvc', 'serveraudit', 'leaderboard', 'crosshair']) {
    const command = commands.get(name);
    assert.ok(isPrefixRestrictedCommand(command));
    const json = command.data.toJSON();
    assert.deepEqual(json.contexts, [InteractionContextType.Guild]);
    check([json]);
  }
  await crosshair.execute(interaction('save', { name: 'demo', code: '0;P;c;1' }));
  client.music = {
    useable: true, getHealthyNodes: () => [{ search: mock.fn() }],
    searchWithFallback: async () => ({ tracks: [{ info: { title: 'demo', author: 'artist' } }] }),
  };
  for (const commandName of ['crosshair', 'valorant', 'play']) {
    const i = interaction('get', { query: commandName === 'valorant' ? 'jet' : 'demo' });
    Object.assign(i, { commandName, isAutocomplete: () => true, respond: mock.fn() });
    await interactionCreate.execute(i, client);
    assert.equal(i.respond.mock.callCount(), 1);
    const choices = i.respond.mock.calls[0].arguments[0];
    assert.ok(choices.length > 0 && choices.length <= 25, commandName);
  }
});
