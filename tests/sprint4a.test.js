import test from 'node:test';
import assert from 'node:assert/strict';
import { InteractionContextType, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { LavalinkNode } from 'lavalink-client';
import { envFlag } from '../src/config/env.js';
import { AGENTS, AGENTS_BY_ROLE, BENCHED_MAPS, COMP_MAPS, MAPS, WEAPONS } from '../src/config/valorant.js';
import { extractV2InteractiveComponents, extractV2Text, validateV2Components } from '../src/utils/componentsV2.js';
import valorant from '../src/commands/valorant/valorant.js';
import lfg from '../src/commands/valorant/lfg.js';
import scrim, { mapPool, splitTeams } from '../src/commands/valorant/scrim.js';

for (const key of ['LAVALINK_DYNAMIC_API', 'LAVALINK_NODES', 'LAVALINK_NODES_BASE64', 'LAVALINK_HOST',
  'DISCORD_TOKEN', 'CLIENT_ID', 'OWNER_IDS', 'OWNER_ID', 'MONGODB_URI', 'LOG_TIMEZONE']) delete process.env[key];
Object.assign(process.env, { LOG_TO_FILE: '0', LOG_LEVEL: 'error', NODE_ENV: 'test' });
const { consoleClock, logger } = await import('../src/utils/logger.js');
const { validateConfig } = await import('../src/config/bot.js');
const { MusicManager, parseLavalinkNodes, fetchDynamicNodes } = await import('../src/music/musicManager.js');
const { PARTY_LIMIT, PARTY_TTL, sweepParties } = await import('../src/services/lfg.js');
const { default: button } = await import('../src/interactions/buttons/lfg/party.js');
const { default: owner } = await import('../src/commands/Core/owner.js');
const rawNode = { host: 'music.test', authorization: 'offline', secure: '1' };
const endpoint = 'https://discovery.test/nodes';

test('Sprint 4A | boolean flags agree at startup and runtime, production still requires MongoDB', () => {
  const keys = ['LOG_TO_FILE', 'MAINTENANCE_MODE', 'LAVALINK_SECURE', 'ALLOW_MEMORY_DB'];
  for (const value of ['true', '1', 'false', '0']) {
    for (const key of keys) process.env[key] = value;
    const enabled = value === 'true' || value === '1';
    assert.equal(envFlag(value), enabled);
    const errors = validateConfig();
    assert.ok(!errors.some(message => keys.some(key => message.startsWith(key))));
    assert.equal(errors.some(message => message.startsWith('MONGODB_URI')), !enabled);
    const [node] = parseLavalinkNodes({ LAVALINK_HOST: 'test', LAVALINK_PASSWORD: 'pw', LAVALINK_SECURE: value });
    assert.equal(node.secure, enabled);
    assert.equal(node.port, enabled ? 443 : 2333);
  }
  Object.assign(process.env, { ALLOW_MEMORY_DB: 'true', NODE_ENV: 'production', LOG_TO_FILE: 'invalid' });
  assert.ok(validateConfig().some(message => message.startsWith('MONGODB_URI')));
  assert.ok(validateConfig().some(message => message.startsWith('LOG_TO_FILE')));
  Object.assign(process.env, { NODE_ENV: 'test', LOG_TO_FILE: '0' });
});

test('Sprint 4A | console uses Manila by default, configured timezone or ISO UTC fallback', () => {
  const date = new Date('2026-12-01T16:30:00Z');
  assert.equal(consoleClock()(date), '00:30:00');
  assert.equal(consoleClock('UTC')(date), '16:30:00');
  assert.equal(consoleClock('bad/zone')(date), date.toISOString());
});

test('Sprint 4A | base64 takes priority and panel-escaped or stringified arrays parse safely', () => {
  const json = JSON.stringify([rawNode]);
  const expected = parseLavalinkNodes({ LAVALINK_NODES: json });
  assert.deepEqual(parseLavalinkNodes({
    LAVALINK_NODES_BASE64: Buffer.from(json).toString('base64'), LAVALINK_NODES: 'bad',
  }), expected);
  for (const escaped of [json.replaceAll('"', '\\"'), json.replaceAll('"', '\\\\"'), JSON.stringify(json)]) {
    assert.deepEqual(parseLavalinkNodes({ LAVALINK_NODES: escaped }), expected);
  }
  assert.throws(() => parseLavalinkNodes({ LAVALINK_NODES_BASE64: 'invalid!' }), /BASE64/);
  const authorization = 'a"b\\c';
  assert.equal(parseLavalinkNodes({ LAVALINK_NODES: JSON.stringify([{ ...rawNode, authorization }]) })[0].authorization, authorization);
});

test('Panel escaping preserves quotes and backslashes in credentials with numeric and boolean TLS flags', () => {
  const authorization = 'a"b\\c\\';
  for (const secure of [0, 1, false, true, ' 1 ', ' 0 ']) {
    const enabled = ['1', 'true'].includes(String(secure).trim());
    assert.equal(envFlag(secure), enabled);
    const json = JSON.stringify([{ ...rawNode, authorization, secure }]);
    for (const data of [json, json.replaceAll('"', '\\"'), json.replaceAll('"', '\\\\"')]) {
      for (const env of [{ LAVALINK_NODES: data }, { LAVALINK_NODES_BASE64: Buffer.from(data).toString('base64') }]) {
        const [node] = parseLavalinkNodes(env);
        assert.equal(node.authorization, authorization);
        assert.equal(node.secure, enabled);
        assert.equal(node.port, enabled ? 443 : 2333);
      }
    }
    assert.equal(parseLavalinkNodes({ LAVALINK_HOST: 'local', LAVALINK_PASSWORD: 'pw', LAVALINK_SECURE: secure })[0].secure, enabled);
  }
  assert.throws(() => parseLavalinkNodes({ LAVALINK_NODES: JSON.stringify([{ ...rawNode, secure: 2 }]) }));
});

test('Sprint 4A | discovery enforces HTTPS, timeout, redirects, streaming byte limit and node schema', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([rawNode]));
  for (const url of ['bad', 'https:foo', 'http://nodes.test', 'https://name:pw@nodes.test']) {
    await assert.rejects(fetchDynamicNodes(url));
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await fetchDynamicNodes(endpoint))[0].port, 443);
  assert.equal(timeout.mock.calls[0].arguments[0], 5000);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'error');
  assert.ok(fetch.mock.calls[0].arguments[1].signal instanceof AbortSignal);
  for (const response of [
    Response.json([{ host: 'test' }]), Response.json([{ ...rawNode, port: 65536 }]),
    Response.json([{ ...rawNode, secure: 'maybe' }]), Response.json([{ ...rawNode, host: 'bad/path' }]),
    new Response('[]', { headers: { 'content-length': '65537' } }),
    Response.json([{ ...rawNode, extra: 'é'.repeat(33000) }]),
    new Response(null, { status: 302 }),
  ]) {
    fetch.mock.mockImplementation(async () => response);
    await assert.rejects(fetchDynamicNodes(endpoint));
  }
});

test('Sprint 4A | API-only startup and coalesced failover add new nodes without polling', async t => {
  const connect = t.mock.method(LavalinkNode.prototype, 'connect', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json([rawNode]));
  const music = new MusicManager({ user: { id: 'bot' } }, { dynamicApi: endpoint });
  t.after(() => music.shutdown());
  assert.equal(fetch.mock.callCount(), 0);
  await Promise.all([music.init(), music.init()]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(connect.mock.callCount(), 1);
  const nm = music.lavalink.nodeManager;
  const [node] = nm.nodes.values();
  fetch.mock.mockImplementation(async () => Response.json([{ ...rawNode, host: 'backup.test' }]));
  nm.emit('disconnect', node, { code: 1006 });
  nm.emit('disconnect', node, { code: 1006 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(connect.mock.callCount(), 2);
  assert.equal(music.getNodeDiagnostics().length, 2);
});

function offlineMusic(t) {
  const music = new MusicManager({ user: { id: 'bot' } }, { nodes: parseLavalinkNodes({ LAVALINK_NODES: JSON.stringify([rawNode]) }) });
  music.lavalink = music.createLavalinkInstance({ id: 'bot', username: 'offline' });
  music.attachListeners();
  t.after(() => music.shutdown());
  const nm = music.lavalink.nodeManager;
  const [node] = nm.nodes.values();
  const connect = t.mock.method(node, 'connect', () => {});
  const timers = [];
  t.mock.method(globalThis, 'setTimeout', (run, delay) => {
    const timer = { run, delay };
    timers.push(timer);
    return timer;
  });
  return { music, nm, node, timers, connect };
}

test('Sprint 4A | native socket retries use a single 5s/15s/45s/2m/5m timer and reset on connect', async t => {
  const { music, nm, node, timers, connect } = offlineMusic(t);
  for (const delay of [5000, 15000, 45000, 120000, 300000, 300000]) {
    node.reconnect();
    node.reconnect();
    assert.equal(timers.length, 1);
    const timer = timers.pop();
    assert.equal(timer.delay, delay);
    await timer.run();
  }
  assert.equal(connect.mock.callCount(), 6);
  nm.emit('connect', node);
  assert.equal(music.getNodeDiagnostics()[0].reconnectAttempts, 0);
  node.reconnect();
  assert.equal(timers[0].delay, 5000);
});

test('Stale reconnect callbacks cannot bypass quarantine, duplicate connecting sockets or retry after shutdown', async t => {
  const { music, nm, node, timers, connect } = offlineMusic(t);
  const error = new Error('lookup', { cause: { code: 'ENOTFOUND' } });
  for (let j = 0; j < 3; j++) nm.emit('error', node, error);
  const [stale, quarantine] = timers;
  await stale.run();
  assert.equal(music.reconnectTimers.get(node.id), quarantine);
  assert.equal(connect.mock.callCount(), 0);
  node.socket = { readyState: 0 };
  await quarantine.run();
  assert.equal(connect.mock.callCount(), 0);
  node.socket = null;
  let fail;
  connect.mock.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const connecting = music.reconnectNodes();
  await music.shutdown();
  fail(error);
  await connecting;
  assert.equal(music.dnsFailures.size, 0);
  assert.equal(music.reconnectTimers.size, 0);
  assert.equal((await music.reconnectNodes()).reconnected, 0);
});

test('Sprint 4A | ENOTFOUND logs once per cooldown, quarantines, and owner can force a retry', async t => {
  const { music, nm, node, timers, connect } = offlineMusic(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const warn = t.mock.method(logger, 'warn', () => {});
  const error = t.mock.method(logger, 'error', () => {});
  const fail = () => {
    nm.emit('error', node, Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
    nm.emit('disconnect', node, { code: 1006 });
    node.reconnect();
  };
  for (const delay of [5000, 15000]) {
    fail();
    now += delay;
    await timers.pop().run();
  }
  fail();
  fail();
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(error.mock.callCount(), 0);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 20 * 60_000);
  const [diag] = music.getNodeDiagnostics();
  assert.equal(diag.quarantined, true);
  assert.equal(diag.state, 'QUARANTINED');
  assert.equal(diag.quarantineUntil, now + 20 * 60_000);
  now += 20 * 60_000;
  await timers.pop().run();
  fail();
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(connect.mock.callCount(), 3);
  process.env.OWNER_IDS = 'owner';
  t.after(() => { delete process.env.OWNER_IDS; });
  const nodesCommand = reconnect => owner.execute({
    client: { music }, user: { id: 'owner' },
    options: { getSubcommand: () => 'nodes', getString: () => node.id, getBoolean: () => reconnect },
    deferReply: payload => assert.equal(payload.flags, MessageFlags.Ephemeral),
    editReply: payload => payload.embeds[0].toJSON().fields[0].value,
  });
  assert.match(await nodesCommand(false), /QUARANTINED/);
  assert.doesNotMatch(await nodesCommand(true), /QUARANTINED/);
  assert.equal(connect.mock.callCount(), 4);
  assert.equal(music.reconnectTimers.size, 0);
});

test('Sprint 4A | all 30 agents are searchable, 13 maps tagged, 20 guns plus knife, Discord choices bounded', async () => {
  function check(data) {
    assert.ok((data.choices?.length ?? 0) <= 25);
    for (const child of data.options ?? []) check(child);
  }
  for (const command of [valorant, lfg, scrim]) check(command.data.toJSON());
  const sub = name => valorant.data.toJSON().options.find(s => s.name === name);
  assert.ok(sub('agent').options[0].autocomplete);
  assert.equal(new Set(AGENTS).size, 30);
  assert.deepEqual(Object.values(AGENTS_BY_ROLE).map(names => names.length), [9, 7, 7, 7]);
  const search = query => valorant.autocomplete({ options: { getFocused: () => query } });
  assert.equal(search('').length, 25);
  for (const name of AGENTS) assert.ok(search(name.toLowerCase()).some(item => item.value === name));
  const info = (command, value) => valorant.execute({
    options: { getSubcommand: () => command, getString: () => value },
    reply: payload => {
      assert.equal(payload.flags, MessageFlags.IsComponentsV2);
      assert.equal('content' in payload || 'embeds' in payload, false);
      validateV2Components(payload.components);
      return extractV2Text(payload);
    },
  });
  assert.match(await info('agent', 'hush'), /Duelist/);
  assert.match(await info('agent', 'Miks'), /Controller/);
  assert.match(await info('agent', 'Veto'), /Sentinel/);
  assert.deepEqual(COMP_MAPS, ['Abyss', 'Bind', 'Corrode', 'Haven', 'Lotus', 'Summit', 'Sunset']);
  assert.deepEqual(BENCHED_MAPS, ['Ascent', 'Breeze', 'Fracture', 'Icebox', 'Pearl', 'Split']);
  assert.equal(new Set(MAPS).size, 13);
  const pool = await info('pool');
  assert.match(pool, /V26 Act 6 · Patch 13\.11/);
  for (const name of MAPS) {
    assert.ok(pool.includes(name));
    assert.match(await info('map', name), COMP_MAPS.includes(name) ? /Active/ : /Out of rotation/);
  }
  assert.equal(sub('weapon').options[0].choices.length, 21);
  assert.equal(Object.values(WEAPONS).filter(type => type !== 'Melee').length, 20);
  assert.equal(WEAPONS['Tactical Knife'], 'Melee');
  assert.match(await info('weapon', 'Bandit'), /Sidearm.*600cr.*8-round/s);
  assert.match(await info('weapon', 'Warden'), /Rifle.*2,900cr.*2x.*18-round.*200 head \/ 50 body \/ 42 leg/s);
});

function partyFixture() {
  const edits = [];
  const channel = { messages: { edit: (...args) => edits.push(args) } };
  const client = { channels: { cache: new Map([['text', channel]]) } };
  const values = { min_rank: 'Iron', max_rank: 'Gold', mode: 'Competitive', region: 'SG', note: '@everyone' };
  const create = async (overrides = {}) => {
    let result;
    await lfg.execute({
      client, id: 'party', user: { id: 'leader' }, guildId: 'server', channelId: 'text',
      options: { getString: key => values[key], getInteger: () => 1 },
      reply: payload => {
        result = payload;
        return { resource: { message: { id: 'card' } } };
      },
      ...overrides,
    });
    return result;
  };
  const click = async (action, user, overrides = {}) => {
    let result;
    const respond = payload => { result = payload; };
    await button.execute({
      user: { id: user }, guildId: 'server', message: { id: 'card' }, reply: respond, update: respond, ...overrides,
    }, client, [action, 'party']);
    return result;
  };
  return { client, edits, create, click };
}

test('Sprint 4A | guild LFG enforces slots, permissions, roster-only pings, leave and close', async () => {
  const { create, click, client } = partyFixture();
  assert.deepEqual(lfg.data.toJSON().contexts, [InteractionContextType.Guild]);
  assert.equal((await create({ guildId: null })).flags, MessageFlags.Ephemeral);
  const card = await create();
  assert.ok(card.flags & MessageFlags.IsComponentsV2);
  assert.deepEqual(card.allowedMentions.parse, []);
  const buttons = extractV2InteractiveComponents(card);
  assert.deepEqual(buttons.map(b => b.label), ['Join', 'Leave', 'Ping Party', 'Close']);
  assert.ok(buttons.every(b => b.label.length <= 45 && b.custom_id.length <= 100 && b.custom_id.startsWith('lfg:')));
  const party = client.lfgParties.get('party');
  assert.equal((await click('join', 'guest', { guildId: 'elsewhere' })).flags, MessageFlags.Ephemeral);
  const joined = await click('join', 'guest');
  assert.ok(extractV2InteractiveComponents(joined)[0].disabled);
  assert.match((await click('join', 'guest')).content, /already/);
  assert.match((await click('join', 'other')).content, /full/);
  assert.deepEqual(party.members, ['leader', 'guest']);
  for (const action of ['ping', 'close']) assert.equal((await click(action, 'guest')).flags, MessageFlags.Ephemeral);
  assert.deepEqual((await click('ping', 'leader')).allowedMentions, { parse: [], users: ['leader', 'guest'] });
  assert.equal((await click('leave', 'leader')).flags, MessageFlags.Ephemeral);
  await click('leave', 'guest');
  assert.deepEqual(party.members, ['leader']);
  await assert.rejects(click('join', 'guest', { update: async () => { throw new Error('edit failed'); } }));
  assert.deepEqual(party.members, ['leader']);
  const closed = await click('close', 'staff', { memberPermissions: { has: bit => bit === PermissionFlagsBits.ManageGuild } });
  assert.ok(closed.flags & MessageFlags.IsComponentsV2);
  assert.deepEqual(extractV2InteractiveComponents(closed), []);
  assert.equal(client.lfgParties.size, 0);
  assert.equal((await click('join', 'other')).flags, MessageFlags.Ephemeral);
});

test('Sprint 4A | LFG removes expired cards at 30 minutes and refuses to exceed the hard cap', async () => {
  const { create, edits, client } = partyFixture();
  await create();
  const { expiresAt } = client.lfgParties.get('party');
  assert.equal(PARTY_TTL, 1800000);
  await sweepParties(client, expiresAt - 1);
  assert.equal(client.lfgParties.size, 1);
  const channel = client.channels.cache.get('text');
  client.channels.cache.clear();
  client.channels.fetch = async id => id === 'text' ? channel : null;
  await sweepParties(client, expiresAt);
  assert.equal(client.lfgParties.size, 0);
  assert.equal(edits[0][0], 'card');
  assert.equal(edits[0][1].flags, MessageFlags.IsComponentsV2);
  assert.equal('content' in edits[0][1] || 'embeds' in edits[0][1], false);
  assert.deepEqual(extractV2InteractiveComponents(edits[0][1]), []);
  for (let i = 0; i < PARTY_LIMIT; i++) client.lfgParties.set(i, {});
  assert.equal((await create()).flags, MessageFlags.Ephemeral);
  assert.equal(client.lfgParties.size, PARTY_LIMIT);
});

test('Sprint 4A | scrim pools, exclusions, random and weighted splits, mentions and voice members', async () => {
  assert.deepEqual(mapPool('comp'), COMP_MAPS);
  assert.deepEqual(mapPool('all'), MAPS);
  assert.deepEqual(mapPool('comp', 'abyss, BIND'), COMP_MAPS.slice(2));
  assert.deepEqual(mapPool('comp', COMP_MAPS.join(',')), []);
  assert.equal(mapPool('all', 'unknown'), null);
  const players = ['Iron', 'Bronze', 'Immortal', 'Radiant', 'Gold'].map((rank, index) => ({
    id: String(index + 1).repeat(18), user: { bot: index === 4 },
    roles: { cache: new Map([[rank, { name: rank }]]) },
  }));
  const random = splitTeams(players);
  assert.deepEqual(random.map(team => team.length), [3, 2]);
  assert.equal(new Set(random.flat()).size, 5);
  const weighted = splitTeams(players.slice(0, 4), true);
  assert.deepEqual(weighted[0], [players[3].id, players[0].id]);
  const cache = new Map(players.map(player => [player.id, player]));
  const voice = players.map(({ id }) => ({ id, channelId: 'voice' }));
  for (const mentions of [null, [...players, players[0]].map(p => `<@${p.id}>`).join(' ')]) {
    const result = await scrim.execute({
      id: 'draft', user: { id: 'host' },
      guildId: 'server', guild: { members: { cache }, voiceStates: { cache: voice } },
      member: { voice: { channel: { id: 'voice' } } },
      options: { getSubcommand: () => 'teams', getString: () => mentions, getBoolean: () => true },
      deferReply: async () => {}, editReply: payload => extractV2Text(payload),
    });
    for (const team of weighted) assert.ok(result.includes(team.map(id => `<@${id}>`).join('\n')));
    assert.ok(!result.includes(players[4].id));
  }
  const flip = await scrim.execute({ guildId: 'server', options: { getSubcommand: () => 'coinflip' }, reply: text => text });
  assert.match(flip, /Attack.*Team ([AB])\n.*Defense.*Team (?!\1)[AB]\n.*First Ban.*Team [AB]/);
});
