import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { ChannelType, ComponentType, InteractionContextType, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { Collection, Db, MongoClient } from 'mongodb';
import { AGENTS, COMP_MAPS, MAPS, WEAPONS } from '../src/config/valorant.js';
import { getGuildBirthdaysKey, getRankLinkKey, getUserLevelKey } from '../src/utils/database/keys.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { scheduleTask } from '../src/utils/taskTimers.js';
import {
  countV2Components, countV2TextChars, extractV2InteractiveComponents, extractV2Text, validateV2Components,
} from '../src/utils/componentsV2.js';

Object.assign(process.env, { LOG_TO_FILE: '0', LOG_LEVEL: 'error', NODE_ENV: 'test' });
for (const key of ['LAVALINK_DYNAMIC_API', 'LAVALINK_NODES', 'LAVALINK_NODES_BASE64', 'LAVALINK_HOST']) delete process.env[key];
const { logger } = await import('../src/utils/logger.js');
const { handleInteractionError, replyUserError } = await import('../src/utils/errorHandler.js');
const { mongoDb } = await import('../src/utils/database/mongoDb.js');
const { default: Bot } = await import('../src/app.js');
const { MusicManager } = await import('../src/music/musicManager.js');
const { loadCommands } = await import('../src/handlers/loaders/commandLoader.js');
const { default: loadInteractions } = await import('../src/handlers/loaders/interactions.js');
const { default: loadEvents } = await import('../src/handlers/loaders/events.js');
const { default: dispatcher } = await import('../src/events/interactionCreate.js');
const { evaluateChannelRule } = await import('../src/services/channelRules.js');
const registry = { buttons: new Map(), selectMenus: new Map(), modals: new Map() };
const commands = await loadCommands(registry);
await loadInteractions(registry);

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function card(payload, privateSend = false) {
  assert.equal(payload.flags, MessageFlags.IsComponentsV2 | (privateSend ? MessageFlags.Ephemeral : 0));
  assert.ok(!('content' in payload || 'embeds' in payload));
  const json = JSON.parse(JSON.stringify(payload));
  validateV2Components(json.components);
  assert.ok(countV2Components(json.components) <= 40);
  assert.ok(countV2TextChars(json.components) <= 4000);
  return { text: extractV2Text(json), controls: extractV2InteractiveComponents(json) };
}

function interaction(client, overrides = {}) {
  return {
    client, guildId: 'guild', channelId: 'chat', id: 'request', user: { id: 'member' },
    member: { id: 'member', voice: { channelId: 'voice' } },
    async deferReply(options) { this.deferred = true; this.visibility = options?.flags; },
    async deferUpdate() { this.deferred = true; },
    async editReply(payload) { this.response = payload; return payload; },
    async reply(payload) { this.response = payload; return payload; },
    async update(payload) { this.response = payload; },
    isAutocomplete: () => false, isChatInputCommand: () => false,
    isButton() { return !this.values; }, isStringSelectMenu() { return !!this.values; },
    ...overrides,
  };
}

async function click(client, control, overrides) {
  const i = interaction(client, { customId: control.custom_id, ...overrides });
  await dispatcher.execute(i, client);
  return i;
}

test('5A | refusal and timeout quarantine once for 20 minutes, reset on success or manual retry', async t => {
  const warn = t.mock.method(logger, 'warn', () => {});
  t.mock.method(Date, 'now', () => 1000);
  for (const code of ['ECONNREFUSED', 'ETIMEDOUT']) {
    const music = new MusicManager({}, { nodes: [{ id: code }] });
    const node = { id: code, connect: t.mock.fn(), connected: false };
    const nm = Object.assign(new EventEmitter(), { nodes: new Map([[code, node]]) });
    music.lavalink = { nodeManager: nm, players: new Map() };
    music.attachListeners();
    const fail = () => nm.emit('error', node, new Error('connect failed', { cause: { code } }));
    fail();
    nm.emit('connect', { ...node, info: { version: '4.2.0' } });
    fail();
    fail();
    assert.equal(music.getNodeDiagnostics()[0].quarantined, false);
    fail();
    fail();
    assert.equal(music.getNodeDiagnostics()[0].quarantineUntil, 1000 + 20 * 60_000);
    assert.equal(warn.mock.calls.filter(call => call.arguments[0].includes(code)).length, 1);
    await music.reconnectNodes(code);
    assert.equal(node.connect.mock.callCount(), 1);
    assert.equal(music.getNodeDiagnostics()[0].quarantined, false);
    await music.shutdown();
  }
});

test('5A | SIGINT cancels timers and drains work before Discord and MongoDB close', async t => {
  const order = [];
  const bot = new Bot({ exit: code => order.push(code) });
  bot.jobs.push({ stop: () => order.push('cron') });
  bot.music = { shutdown: () => order.push('music') };
  bot.destroy = () => order.push('discord');
  bot.db = { close: () => order.push('mongo') };
  const job = deferred();
  bot.activeJobs.add(job.promise);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  scheduleTask(bot, () => order.push('late timer'), 50);
  const stopped = bot.shutdown('SIGINT');
  await flush();
  t.mock.timers.tick(60);
  assert.deepEqual(order, ['cron', 'music']);
  job.resolve();
  await stopped;
  assert.deepEqual(order, ['cron', 'music', 'discord', 'mongo', 0]);
});

test('SIGINT drains in-flight event handlers and fired timers before teardown', async t => {
  const order = [];
  const bot = new Bot({ exit: () => order.push('exit') });
  await loadEvents(bot);
  const event = deferred();
  const timer = deferred();
  bot.db = { get: () => event.promise, close: () => order.push('mongo') };
  bot.destroy = () => order.push('discord');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  scheduleTask(bot, () => timer.promise, 5);
  t.mock.timers.tick(5);
  const member = { client: bot, user: {}, guild: { id: 'g' } };
  bot.emit('guildMemberAdd', member);
  const stopped = bot.shutdown('SIGINT');
  await flush();
  assert.deepEqual(order, []);
  event.resolve(null);
  await flush();
  assert.equal(bot.activeJobs.size, 1);
  assert.deepEqual(order, []);
  timer.resolve();
  await stopped;
  assert.deepEqual(order, ['discord', 'mongo', 'exit']);
});

test('owner shutdown releases its event before waiting on active jobs', async t => {
  const previous = process.env.OWNER_IDS;
  process.env.OWNER_IDS = 'owner';
  t.after(() => {
    if (previous === undefined) delete process.env.OWNER_IDS;
    else process.env.OWNER_IDS = previous;
  });
  const bot = new Bot({ exit: t.mock.fn() });
  bot.db = { close: t.mock.fn() };
  bot.destroy = t.mock.fn();
  await loadEvents(bot);
  bot.commands = commands;
  bot.emit('interactionCreate', interaction(bot, {
    commandName: 'owner', user: { id: 'owner' }, isChatInputCommand: () => true,
    options: { getSubcommand: () => 'shutdown' },
  }));
  await flush();
  assert.equal(bot.exit.mock.callCount(), 1);
  assert.equal(bot.activeJobs.size, 0);
});

test('admin configuration commands defer privately before loading guild settings', async () => {
  for (const [commandName, sub] of [['logging', 'status'], ['levelrewards', 'list']]) {
    const calls = [];
    const client = { commands, cooldowns: new Map(), db: { get: async () => { calls.push('read'); return null; } } };
    const permissions = { has: bit => bit === PermissionFlagsBits.Administrator };
    const i = interaction(client, {
      commandName, guild: { id: 'guild' }, member: { permissions }, memberPermissions: permissions,
      isChatInputCommand: () => true, options: { getSubcommandGroup: () => null, getSubcommand: () => sub },
      async deferReply({ flags }) { calls.push(flags); this.deferred = true; },
    });
    await dispatcher.execute(i, client);
    assert.deepEqual(calls.slice(0, 2), [MessageFlags.Ephemeral, 'read']);
    assert.equal(calls.filter(x => x === MessageFlags.Ephemeral).length, 1);
    card(i.response);
  }
});

test('5A | transient get and list retry once after 250 ms, failures stay failures and close drains reads', async t => {
  process.env.MONGODB_URI = 'mongodb://localhost/offline';
  t.mock.method(MongoClient.prototype, 'connect', async function () { return this; });
  t.mock.method(Db.prototype, 'command', async () => ({ ok: 1 }));
  const close = t.mock.method(MongoClient.prototype, 'close', async () => {});
  const log = t.mock.method(logger, 'error', () => {});
  await mongoDb.connect();
  t.after(async () => { await mongoDb.close(); delete process.env.MONGODB_URI; });
  const timeout = Object.assign(new Error('timeout'), { name: 'MongoNetworkTimeoutError' });
  let reads = 0;
  const find = t.mock.method(Collection.prototype, 'findOne', async () => {
    if (++reads === 1) throw timeout;
    return { value: 42 };
  });
  let lists = 0;
  t.mock.method(Collection.prototype, 'find', () => ({
    project: () => ({ toArray: async () => {
      if (++lists === 1) throw Object.assign(new Error('selection'), { name: 'MongoServerSelectionError' });
      return [{ _id: 'key' }];
    } }),
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = mongoDb.get('key', 0);
  const list = mongoDb.list();
  await flush();
  t.mock.timers.tick(249);
  await flush();
  assert.deepEqual([reads, lists], [1, 1]);
  t.mock.timers.tick(1);
  assert.deepEqual(await Promise.all([read, list]), [42, ['key']]);
  assert.deepEqual([reads, lists], [2, 2]);
  assert.equal(log.mock.callCount(), 0);
  find.mock.mockImplementation(async () => { throw timeout; });
  const failed = assert.rejects(mongoDb.get('another', 0), timeout);
  await flush();
  t.mock.timers.tick(250);
  await failed;
  assert.equal(find.mock.callCount(), 4);
  const late = deferred();
  find.mock.mockImplementation(() => late.promise);
  const result = mongoDb.get('another');
  const closing = mongoDb.close();
  await flush();
  assert.equal(close.mock.callCount(), 0);
  late.resolve({ value: 7 });
  assert.equal(await result, 7);
  await closing;
  assert.equal(close.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(c => c.arguments)), /MongoClientClosedError/);
});

test('5A | bot joins and departures skip welcome storage entirely', async t => {
  const get = t.mock.fn(async () => ({}));
  for (const event of ['guildMemberAdd', 'guildMemberRemove']) {
    const { default: handler } = await import(`../src/events/${event}.js`);
    await handler.execute({ user: { bot: true }, guild: { id: 'guild' }, client: { db: { get } } });
  }
  assert.equal(get.mock.callCount(), 0);
});

test('5A | errors keep stack traces private and never edit the source panel after deferUpdate', async t => {
  t.mock.method(logger, 'error', () => {});
  const i = interaction({});
  await handleInteractionError(i, new Error('sensitive internal cause'));
  const { text } = card(i.response, true);
  assert.doesNotMatch(text, /sensitive|Error:| at /);
  assert.match(text, /Ref:|admin/);
  i.deferred = true;
  await replyUserError(i, { type: 'permission', message: 'Access denied' });
  assert.match(card(i.response).text, /Access denied.*admin/s);
  i.message = {};
  i.followUp = t.mock.fn();
  await handleInteractionError(i, new Error('timeout'));
  card(i.followUp.mock.calls[0].arguments[0], true);
});

test('5A | 69 commands, member help, guild contexts and Music voice routing', async () => {
  assert.equal(commands.size, 69);
  const { createInitialHelpMenu } = await import('../src/commands/Core/help.js');
  const help = extractV2Text(await createInitialHelpMenu(registry));
  for (const name of ['profile', 'search']) {
    const data = commands.get(name).data.toJSON();
    assert.deepEqual(data.contexts, [InteractionContextType.Guild]);
    assert.equal(data.default_member_permissions, undefined);
    assert.ok(help.includes('/' + name));
  }
  const command = commands.get('search');
  assert.equal(command.category, 'Music');
  const i = interaction(registry, { commandName: 'search', channel: { type: ChannelType.GuildVoice } });
  assert.equal(evaluateChannelRule({ command, interaction: i, rules: { allowMusicInVoiceChats: true } }).reason, 'voice_music_allowed');
});

test('5A | profile uses saved data, private stats follow the target and sync follows the clicker', async t => {
  const db = new MemoryStorage();
  const api = {
    configured: true,
    account: t.mock.fn(async profile => ({ puuid: profile.name })),
    mmr: t.mock.fn(async () => ({ current: { tier: { name: 'Gold 2' }, rr: 15 }, peak: { tier: { name: 'Diamond' } } })),
    matches: async () => [],
  };
  const client = { ...registry, db, valorantApi: api };
  const target = { id: 'target', username: 'Target', displayAvatarURL: () => 'https://example.org/avatar.png' };
  for (const name of ['target', 'member']) {
    await db.set(getRankLinkKey('guild', name), { name, tag: 'PH', puuid: name, lastRank: 'Silver 2', lastRR: 0, peakRank: 'Gold' });
  }
  await db.set(getUserLevelKey('guild', target.id), { level: 1, xp: 52, totalXp: 102 });
  await db.set(getGuildBirthdaysKey('guild'), { target: { month: 5, day: 6, year: 2002 } });
  const i = interaction(client, {
    options: { getUser: () => target, getMember: () => ({ displayName: 'Display', joinedTimestamp: 123000 }) },
  });
  const payload = await commands.get('profile').execute(i);
  const { text, controls } = card(payload);
  assert.match(text, /Display.*<t:123:D>.*May 6.*Level 1.*#1.*▰.*52 \/ 105 XP.*target#PH.*Silver 2.*0 RR.*Peak Gold/s);
  assert.doesNotMatch(text, /2002/);
  assert.equal(payload.components[0].toJSON().components[0].accessory.type, ComponentType.Thumbnail);
  assert.equal(api.account.mock.callCount() + api.mmr.mock.callCount(), 0);
  assert.deepEqual(controls.map(b => b.label), ['Valostats', 'Sync Rank', 'Leaderboard']);
  const stats = await click(client, controls[0]);
  assert.equal(stats.visibility, MessageFlags.Ephemeral);
  assert.match(card(stats.response).text, /target#PH.*Gold 2/s);
  const sync = await click(client, controls[1], { guild: { roles: { cache: new Map() } } });
  assert.equal(sync.visibility, MessageFlags.Ephemeral);
  assert.equal(api.account.mock.calls[1].arguments[0].name, 'member');
  assert.equal(api.account.mock.calls[1].arguments[1], true);
  assert.equal((await db.get(getRankLinkKey('guild', target.id))).lastRank, 'Silver 2');
  const board = await click(client, controls[2]);
  assert.equal(board.visibility, MessageFlags.Ephemeral);
  assert.match(card(board.response).text, /XP Leaderboard/);
  await db.delete(getRankLinkKey('guild', 'member'));
  const own = await commands.get('profile').execute(interaction(client, { options: { getUser: () => null } }));
  assert.match(card(own).text, /Unranked.*ranklink link/s);
});

function musicClient(t) {
  const tracks = Array.from({ length: 24 }, (_, j) => ({
    encoded: 'encoded-' + j, info: { title: 'Track ' + j + 'x'.repeat(120), author: 'y'.repeat(120), duration: 8000 },
  }));
  const node = { id: 'current' };
  const player = { node, voiceChannelId: 'voice', queue: { tracks } };
  const music = {
    configured: true, useable: true, getHealthyNodes: () => [{ id: 'less busy' }, node],
    getPlayer: () => player, getOrCreatePlayer: async () => player,
    enqueue: t.mock.fn(async () => false), searchWithFallback: t.mock.fn(async () => ({ tracks })),
  };
  return { ...registry, tracks, music };
}

test('5A | play debounces, caches up to eight suggestions and times out without waiting for Lavalink', async t => {
  const client = musicClient(t);
  const run = (query, age = 0) => commands.get('play').autocomplete(interaction(client, {
    options: { getFocused: () => query }, createdTimestamp: Date.now() - age,
  }), client);
  assert.deepEqual(await run('ab'), []);
  const [stale, fresh] = await Promise.all([run('old'), run('new')]);
  assert.deepEqual(stale, []);
  assert.equal(fresh.length, 8);
  assert.ok(fresh.every(item => item.name.length <= 100 && item.value.length <= 100));
  assert.deepEqual(await run('new'), fresh);
  assert.equal(client.music.searchWithFallback.mock.callCount(), 1);
  assert.equal(client.music.searchWithFallback.mock.calls[0].arguments[0].id, 'current');
  client.music.searchWithFallback.mock.mockImplementation(() => new Promise(() => {}));
  const start = Date.now();
  assert.deepEqual(await run('slow', 1700), []);
  assert.ok(Date.now() - start < 1200);
  assert.deepEqual(await run('expired', 2200), []);
  client.music.useable = false;
  assert.deepEqual(await run('new'), []);
  assert.equal(client.music.searchWithFallback.mock.callCount(), 2);
});

test('5A | search selects one exact track, rejects replay, other members, voice changes and expiration', async t => {
  const client = musicClient(t);
  const run = async id => {
    const i = interaction(client, { id, commandName: 'search', options: { getString: () => 'query' } });
    const payload = await commands.get('search').execute(i);
    assert.equal(i.visibility, MessageFlags.Ephemeral);
    const [menu] = card(payload).controls;
    assert.equal(menu.type, ComponentType.StringSelect);
    assert.equal(menu.options.length, 5);
    return menu;
  };
  const select = (menu, overrides) => click(client, menu, { values: [menu.options[3].value], ...overrides });
  const menu = await run('first');
  card((await select(menu, { user: { id: 'guest' } })).response, true);
  assert.match(card((await select(menu)).response).text, /Queued.*Track 3/s);
  assert.equal(client.music.enqueue.mock.calls[0].arguments[1], client.tracks[3]);
  card((await select(menu)).response, true);
  assert.match(card((await select(await run('second'), { member: { voice: { channelId: 'elsewhere' } } })).response).text, /Cannot queue/);
  const expired = await run('third');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 60_001);
  card((await select(expired)).response, true);
  assert.equal(client.music.enqueue.mock.callCount(), 1);
  assert.equal(client.music.searchWithFallback.mock.callCount(), 3);
});

test('5A | queue navigates live pages and clamps when tracks are removed', async t => {
  const client = musicClient(t);
  const first = await commands.get('queue').execute(interaction(client, { commandName: 'queue', options: { getInteger: () => null } }));
  const [prev, next] = card(first).controls;
  assert.ok(prev.disabled);
  assert.equal(next.custom_id, 'music_queue_page:2');
  const second = (await click(client, next, { message: first })).response;
  assert.match(card(second).text, /Track 10.*Page 2 of 3/s);
  const [back, forward] = card(second).controls;
  assert.match(card((await click(client, back, { message: second })).response).text, /Page 1 of 3/);
  client.tracks.length = 12;
  assert.ok(card((await click(client, forward, { message: second })).response).controls[1].disabled);
});

test('5A | every VALORANT entry renders a complete kit, map guide or gun stat line', async () => {
  const lookup = (sub, name) => commands.get('valorant').execute({
    options: { getSubcommand: () => sub, getString: () => name },
    reply: payload => card(payload).text,
  });
  const guns = Object.keys(WEAPONS).filter(name => WEAPONS[name] !== 'Melee');
  assert.deepEqual([AGENTS.length, MAPS.length, guns.length], [30, 13, 20]);
  for (const name of AGENTS) {
    const text = await lookup('agent', name);
    assert.match(text, /Patch/);
    assert.match(text, /\*\*Signature:\*\* .{15,}/);
    assert.match(text, /\*\*Ultimate:\*\* .{15,}/);
    assert.match(text, /\*\*Abilities:\*\* .{15,}/);
  }
  for (const name of MAPS) {
    const text = await lookup('map', name);
    assert.match(text, COMP_MAPS.includes(name) ? /Active/ : /Out of rotation/);
    assert.match(text, /A \/ B/);
  }
  for (const name of guns) {
    const text = await lookup('weapon', name);
    assert.match(text, /\dcr.*\d+-round.*\d+ head \/ \d+ body \/ \d+ leg/s);
    assert.ok(text.includes(WEAPONS[name].mode));
  }
});

test('5A | scrim draft allows creator and ManageGuild only, retains decisions and expires at 30 minutes', async t => {
  const members = ['one', 'two', 'three', 'four'].map(id => ({ id, user: {} }));
  const guild = {
    members: { cache: new Map(members.map(m => [m.id, m])) },
    voiceStates: { cache: members.map(m => ({ id: m.id, channelId: 'voice' })) },
  };
  const i = interaction(registry, {
    guild, member: { voice: { channel: { id: 'voice' } } },
    options: { getSubcommand: () => 'teams', getString: () => null, getBoolean: () => false },
  });
  const { controls } = card(await commands.get('scrim').execute(i));
  assert.deepEqual(controls.map(c => c.label), ['Reroll Teams', 'Pick Random Map', 'Coinflip']);
  const guest = { user: { id: 'guest' } };
  card((await click(registry, controls[0], guest)).response, true);
  const map = await click(registry, controls[1], { ...guest, memberPermissions: new Set([PermissionFlagsBits.ManageGuild]) });
  assert.ok(COMP_MAPS.some(name => card(map.response).text.includes(name)));
  await click(registry, controls[2]);
  const reroll = card((await click(registry, controls[0])).response);
  assert.match(reroll.text, /Map.*Attack.*Defense.*First Ban/s);
  for (const m of members) assert.ok(reroll.text.includes(`<@${m.id}>`));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 30 * 60_000);
  card((await click(registry, controls[1])).response, true);
});

test('5A | ranked LFG uses the linked tier only when compatible with explicit choices', async () => {
  const client = { db: new MemoryStorage() };
  await client.db.set(getRankLinkKey('guild', 'member'), { lastRank: 'Diamond 3' });
  const run = async (name, args = {}) => {
    const i = interaction(client, {
      channel: { name }, options: { getInteger: () => 2, getString: k => args[k] ?? null },
      reply: () => ({ resource: { message: { id: 'message' } } }),
      editReply: () => ({ id: 'message' }),
    });
    await commands.get('lfg').execute(i);
    return client.lfgParties.get(i.id).minRank;
  };
  assert.equal(await run('lfg-ranked'), 'Diamond');
  assert.equal(await run('lfg-comp', { min_rank: 'Gold' }), 'Gold');
  assert.equal(await run('lfg-ranked', { max_rank: 'Silver' }), 'Unranked');
  assert.equal(await run('general'), null);
  assert.equal(await run('unranked'), null);
});
