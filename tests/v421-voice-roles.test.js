import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { ChannelType, Collection, MessageFlags, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { loadCommands } from '../src/handlers/loaders/commandLoader.js';
import { createInitialHelpMenu } from '../src/commands/Core/help.js';
import { createAllCommandsMenu, createCategoryCommandsMenu } from '../src/handlers/help/helpSelectMenus.js';
import { extractV2Text, validateV2Components } from '../src/utils/componentsV2.js';
import { canRunCommand, enforceDefaultCommandPermissions } from '../src/utils/permissionGuard.js';
import { supportsPrefixExecution } from '../src/utils/messageAdapter.js';
import { evaluateChannelRule } from '../src/services/channelRules.js';
import { evaluateMusicAccess } from '../src/music/djGuard.js';
import { MusicManager, parseLavalinkNodes } from '../src/music/musicManager.js';
import { getGuildMusicConfig, updateGuildMusicConfig } from '../src/music/musicState.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getRankLinkKey, getRankRolesKey } from '../src/utils/database/keys.js';
import { runRankAutoSync } from '../src/services/rankLinkService.js';
import { RANKS } from '../src/config/valorant.js';
import { setPending } from '../src/services/verifySessions.js';
import verify from '../src/interactions/buttons/verifyFlow.js';

process.env.OWNER_IDS = 'owner';
process.env.OWNER_ID = 'legacy';
const commands = await loadCommands({});
const perms = (...bits) => new PermissionsBitField(bits);
const client = { commands };
const owners = new Set(['owner', 'status', 'botstatus', 'synclevels']);
const admins = new Set([
  'ban', 'cases', 'channellock', 'clear', 'dm', 'kick', 'lock', 'logging', 'purge', 'say', 'slowmode',
  'timeout', 'unban', 'unlock', 'untimeout', 'usernotes', 'warn', 'warnings',
  'channelrules', 'serveraudit', 'setroles', 'deleterole', 'setlevel', 'levelchannel', 'levelrewards',
  'welcomesetup', 'giveaway', 'poll', 'verify', 'dj', '247',
]);

function interaction(overrides = {}) {
  return {
    user: { id: 'member' }, guildId: 'guild', memberPermissions: perms(),
    async reply(payload) { this.response = payload; return payload; },
    async deferReply(payload) { this.deferred = true; this.visibility = payload?.flags; },
    async editReply(payload) { this.response = payload; return payload; },
    ...overrides,
  };
}

async function catalog(viewer) {
  const pages = [];
  for (let page = 1; ; page++) {
    const payload = await createAllCommandsMenu(page, client, { interaction: viewer });
    validateV2Components(payload.components);
    pages.push(extractV2Text(payload));
    if (page === payload.totalPages) return pages.join('\n');
  }
}

test('v4.2.1 | every builder, runtime guard, help page and category follows the access policy', async () => {
  const member = interaction();
  const admin = interaction({ memberPermissions: perms(P.Administrator) });
  const owner = interaction({ user: { id: 'owner' } });
  const memberHelp = await catalog(member);
  const staffHelp = await catalog(admin);
  assert.equal(await catalog(owner), staffHelp);
  const initial = JSON.stringify(await createInitialHelpMenu(client, { interaction: member }));
  assert.doesNotMatch(initial, /Moderation|channelrules|setroles|serveraudit|ranklink panel/);
  assert.doesNotMatch(memberHelp, /ranklink (panel|autosync|setrole|roles)|tempvc (setup|disable|status)|nickname admin-set/);
  assert.match(staffHelp, /ranklink setrole/);
  const categories = new Map();
  for (const [name, command] of commands) {
    const expected = owners.has(name) ? '0' : admins.has(name) ? '8' : undefined;
    assert.equal(command.data.toJSON().default_member_permissions, expected, name);
    assert.equal(canRunCommand(admin, command), !owners.has(name), name);
    assert.ok(canRunCommand(owner, command), name);
    const mention = new RegExp('/' + name + '(?: |:|`)');
    assert.match(staffHelp, mention, name);
    assert.equal(mention.test(memberHelp), !expected, name);
    if (!categories.has(command.category)) {
      categories.set(command.category, extractV2Text(await createCategoryCommandsMenu(command.category, client, { interaction: member })));
    }
    assert.equal(mention.test(categories.get(command.category)), !expected, name);
    if (!expected) {
      assert.ok(canRunCommand(member, command), name);
      continue;
    }
    assert.equal(supportsPrefixExecution(command), false);
    for (const permissions of [undefined, perms(), perms(P.ManageGuild, P.ModerateMembers), ...(owners.has(name) ? [perms(P.Administrator)] : [])]) {
      const i = interaction({ commandName: name, memberPermissions: permissions });
      assert.equal(await enforceDefaultCommandPermissions(i, command, { guildConfig: { modRole: 'member' } }), false, name);
      assert.equal(i.response.flags, MessageFlags.Ephemeral);
      delete i.response;
      await command.execute(i);
      assert.equal(i.visibility ?? i.response.flags, MessageFlags.Ephemeral, name);
      assert.match(i.response.content, /owner|administrator/i);
    }
  }
  delete process.env.OWNER_IDS;
  assert.equal(canRunCommand(interaction({ user: { id: 'legacy' } }), commands.get('owner')), false);
  process.env.OWNER_IDS = 'owner';
});

test('v4.2.1 | member-visible commands deny management operations without Manage Server', async () => {
  for (const [name, actions] of [['ranklink', ['panel', 'autosync', 'roles', 'setrole']], ['tempvc', ['setup', 'disable', 'status']], ['crosshair', ['save', 'delete']]]) {
    for (const action of actions) {
      const i = interaction({
        client: { db: { get: async () => [{ name: 'custom' }] } },
        options: { getSubcommand: () => action, getString: k => k === 'scope' ? 'server' : 'custom' },
      });
      await commands.get(name).execute(i);
      assert.match(i.response.content, /Manage Server/);
      assert.equal(i.visibility, MessageFlags.Ephemeral);
    }
  }
});

const vc = '2'.repeat(18);
const guildId = '1'.repeat(18);
const listeners = { id: vc, members: [{ user: { bot: false } }, { user: { bot: false } }] };
const listener = { voice: { channelId: vc, channel: listeners }, permissions: perms() };

test('v4.2.1 | a listener can queue from voice and stage chats under both kinds of music rule', async () => {
  const queued = [];
  const player = { voiceChannelId: vc, queue: { current: { requester: 'someone-else' } } };
  const music = {
    configured: true, useable: true, getPlayer: () => player, getOrCreatePlayer: async () => player,
    searchWithFallback: async () => ({ tracks: [{ info: { title: 'Song' } }] }),
    enqueue: async (_, track) => { queued.push(track); return false; },
  };
  const i = interaction({
    commandName: 'play', client: { music }, member: listener, channelId: vc,
    channel: { id: vc, partial: true, isVoiceBased: () => false }, options: { getString: () => 'Song' },
  });
  const command = commands.get('play');
  for (const type of [ChannelType.GuildVoice, ChannelType.GuildStageVoice]) {
    i.guild = { channels: { cache: new Map([[vc, { type }]]) } };
    for (const rules of [{ commands: { play: ['text'] } }, { categories: { MUSIC: ['text'] } }]) {
      const check = () => evaluateChannelRule({ interaction: i, command: { ...command, category: 'mUsIc' }, rules });
      assert.equal(check().reason, 'voice_music_allowed');
      rules.allowMusicInVoiceChats = false;
      assert.equal(check().allowed, false);
    }
  }
  assert.ok(evaluateMusicAccess({ action: 'play', player, member: listener }).allowed);
  assert.equal(evaluateMusicAccess({ action: 'skip', player, member: listener }).allowed, false);
  await command.execute(i);
  assert.equal(queued.length, 1);
  assert.match(i.response.content, /Added \*\*Song\*\* to queue \(#1\)/);
});

test('v4.2.1 | 24/7 recovery waits for both gateway packets, survives intentional leave and preserves playback', async () => {
  const events = [];
  let session = 0;
  const guild = { id: guildId, channels: { cache: new Map([[vc, listeners]]) } };
  const client = { user: { id: 'bot' }, guilds: { cache: new Map([[guildId, guild]]) }, db: new MemoryStorage() };
  const nodes = parseLavalinkNodes({ LAVALINK_HOST: 'offline.invalid', LAVALINK_PASSWORD: 'mock' });
  const music = client.music = new MusicManager(client, { nodes });
  const ll = music.lavalink = music.createLavalinkInstance(client.user);
  ll.initiated = true;
  music.attachListeners();
  const node = ll.nodeManager.nodes.values().next().value;
  Object.defineProperty(node, 'connected', { value: true, writable: true });
  node.info = { version: '4.2.1' };
  node.sessionId = 'initial';
  node.request = async () => undefined;
  const player = ll.createPlayer({ node, guildId, voiceChannelId: vc });
  player.voice = { token: 'expired', endpoint: 'old', sessionId: 'stale', channelId: vc };
  player.connected = true;
  const stay247 = { enabled: true, voiceChannelId: vc, textChannelId: null };
  await updateGuildMusicConfig(client.db, guildId, { stay247 });
  const state = channel_id => music.sendRawData({ t: 'VOICE_STATE_UPDATE', d: {
    user_id: 'bot', guild_id: guildId, channel_id, session_id: 'fresh-' + session,
  } });
  guild.shard = { send({ d }) {
    if (!d.channel_id) {
      events.push('disconnect');
      state(null);
      return;
    }
    assert.equal(d.channel_id, vc);
    session++;
    events.push('connect');
    // Exercise server-first gateway delivery. No stale session may be reused.
    music.sendRawData({ t: 'VOICE_SERVER_UPDATE', d: { guild_id: guildId, endpoint: 'new', token: 'new-' + session } });
    setImmediate(() => state(vc));
  } };
  player.play = async options => {
    assert.equal(player.voice.sessionId, 'fresh-' + session);
    assert.equal(player.voice.token, 'new-' + session);
    events.push(['play', options?.paused]);
    player.playing = true;
  };
  player.filterManager.applyPlayerFilters = async () => {};
  player.queue.add = async track => player.queue.tracks.push(track);
  node.connected = false;
  ll.nodeManager.emit('disconnect', node, { code: 1006 });
  node.connected = true;
  ll.nodeManager.emit('connect', node);
  ll.nodeManager.emit('raw', node, { op: 'ready', resumed: false });
  node.sessionId = 'restarted';
  await flush();
  await music.enqueueTasks.get(player);
  assert.deepEqual(events, ['disconnect', 'connect']);
  await music.enqueue(player, { info: { title: 'first' } });
  assert.deepEqual(events, ['disconnect', 'connect', ['play', undefined]]);
  const track = { info: { title: 'current' } };
  player.queue.current = track;
  const queue = [...player.queue.tracks];
  const run = async member => {
    const i = interaction({ client, guild, guildId, commandName: 'reconnect', member });
    await commands.get('reconnect').execute(i);
    return i.response.content;
  };
  assert.match(await run(listener), /Only a DJ/);
  assert.match(await run({ ...listener, permissions: perms(P.ManageGuild) }), /Reconnected/);
  assert.equal(player.queue.current, track);
  assert.deepEqual(player.queue.tracks, queue);
  assert.deepEqual(events.slice(-3), ['disconnect', 'connect', ['play', false]]);
  player.queue.current = null;
  player.playing = false;
  assert.match(await run(listener), /Reconnected/);
  ll.emit('playerSocketClosed', player, { code: 4017, reason: 'stale' });
  await music.enqueue(player, { info: { title: 'next' } });
  assert.deepEqual(events.slice(-3), ['disconnect', 'connect', ['play', undefined]]);
  assert.equal(session, 4);
  player.playing = false;
  player.voice.token = null;
  node.request = async () => { throw new Error('Node rejected the voice update'); };
  const before = [...player.queue.tracks];
  await assert.rejects(music.enqueue(player, { info: { title: 'failed' } }), /handshake failed/);
  assert.deepEqual(player.queue.tracks, before);
  assert.deepEqual(events.slice(-2), ['disconnect', 'connect']);
  assert.equal(music.needsVoiceReset(player), true);
  assert.equal(music.getPlayer(guildId), player);
  assert.deepEqual((await getGuildMusicConfig(client.db, guildId)).stay247, stay247);
});

function ranksFixture() {
  const roles = new Collection();
  const role = (id, name, position = 2) => {
    const created = { id, name, position, permissions: perms() };
    roles.set(id, created);
    return created;
  };
  const held = new Collection();
  const member = {
    id: 'member', roles: {
      cache: held, add: async value => { const id = value.id ?? value; held.set(id, roles.get(id)); },
      remove: async id => held.delete(id),
    },
  };
  const guild = {
    id: 'guild', roles: { cache: roles, create: async ({ name }) => role(name, name) },
    members: {
      me: { permissions: perms(P.ManageRoles), roles: { highest: { position: 10 } } },
      cache: new Map([[member.id, member]]), fetch: async () => member,
    },
  };
  member.guild = guild;
  const client = {
    guilds: { cache: new Map([[guild.id, guild]]) }, db: new MemoryStorage(),
    valorantApi: {
      configured: true,
      account: async () => ({ puuid: 'player' }),
      mmr: async (_, fresh) => {
        assert.equal(fresh, true);
        return { puuid: 'player', current: { tier: { name: 'Gold 1' }, rr: 42 } };
      },
    },
  };
  const make = (sub, args = {}, bit) => interaction({
    guild, member, client, memberPermissions: bit ? perms(bit) : perms(),
    options: { getSubcommand: () => sub, getString: k => args[k] ?? null, getRole: k => args[k] },
  });
  const link = async () => (await commands.get('ranklink').execute(make('link', {
    riot_id: 'Player#PH', region: 'na', platform: 'console',
  }))).content;
  return { make, role, held, client, link };
}

test('v4.2.1 | slash link prefers the exact decorated division, then base, and reports blocked or missing roles', async () => {
  const { role, held, client, link } = ranksFixture();
  held.set('old', role('old', '【Silver】 • 2'));
  held.set('other', role('other', 'Gold supporter'));
  assert.match(await link(), /No matching role.*Gold 1/);
  assert.equal((await client.db.get(getRankLinkKey('guild', 'member'))).platform, 'console');
  const gold = role('gold', '🥇 Gold', 10);
  assert.match(await link(), /hierarchy.*<@&gold>/);
  assert.ok(held.has('old'));
  gold.position = 3;
  assert.match(await link(), /Gold 1 · 42 RR.*Assigned <@&gold>.*Removed <@&old>/);
  assert.deepEqual([...held.keys()], ['other', 'gold']);
  role('division', '🏅 [GOLD • 1]');
  assert.match(await link(), /Assigned <@&division>.*Removed <@&gold>/);
  assert.deepEqual([...held.keys()], ['other', 'division']);
});

test('v4.2.1 | setup, link, rankupdate, verification and background sync share guild mappings', async () => {
  const { make, role, held, client, link } = ranksFixture();
  const custom = role('custom', 'Squad A');
  const silver = role('silver', 'Silver');
  role('gold', '🥇 Gold');
  await commands.get('setroles').execute(make('create-ranks', {}, P.Administrator));
  const ids = await client.db.get(getRankRolesKey('guild'));
  assert.equal(ids.Gold, 'gold');
  assert.ok(RANKS.every(name => ids[name]));
  silver.name = 'Squad B';
  const ranklink = commands.get('ranklink');
  const set = await ranklink.execute(make('setrole', { tier: 'Gold', role: custom }, P.ManageGuild));
  assert.match(set.content, /<@&custom>/);
  const list = await ranklink.execute(make('roles', {}, P.ManageGuild));
  assert.equal(list.flags, MessageFlags.IsComponentsV2);
  validateV2Components(list.components);
  const listText = extractV2Text(list);
  for (const tier of RANKS) assert.ok(listText.includes(tier));
  role('exact', 'Gold 1');
  held.set('silver', silver);
  assert.match(await link(), /Assigned <@&custom>.*Removed <@&silver>/);
  const updated = await commands.get('rankupdate').execute(make(null, { rank: 'Silver' }));
  assert.match(updated.content, /Assigned <@&silver>.*Removed <@&custom>/);
  const tick = await runRankAutoSync(client, { now: Date.now() + 7 * 3_600_000 });
  assert.equal(tick.updated, 1);
  assert.deepEqual([...held.keys()], ['custom']);
  for (const name of ['Male', '13-17', 'Verified']) role(name, name);
  const i = make();
  i.deferUpdate = async () => { i.deferred = true; };
  i.followUp = async () => {};
  setPending(i, { age: '13-17', gender: 'Male', rank: 'Silver' });
  await verify.find(handler => handler.name === 'verify_confirm').execute(i);
  assert.match(i.response.content, /Assigned <@&silver>.*Removed <@&custom>/);
  assert.ok(held.has('Verified'));
  assert.ok(!held.has('custom'));
});

test('v4.2.1 | a failed role mapping read cannot silently fall back to a name match', async () => {
  const { role, client, held, link } = ranksFixture();
  held.set('old', role('old', 'Silver'));
  role('gold', 'Gold');
  const get = client.db.get.bind(client.db);
  client.db.get = async key => {
    if (key === getRankRolesKey('guild')) throw new Error('Role mapping read failed');
    return get(key);
  };
  await assert.rejects(link(), /Role mapping read failed/);
  assert.deepEqual([...held.keys()], ['old']);
  client.db.get = get;
  assert.match(await link(), /Assigned <@&gold>/);
});

test('v4.2.1 | LFG shows a voice mention only for a connected leader', async () => {
  for (const member of [listener, {}]) {
    const i = interaction({
      id: 'party', member, client: {}, options: { getInteger: () => 2, getString: () => null },
      async reply(card) { this.card = card; return { resource: { message: { id: 'message' } } }; },
    });
    await commands.get('lfg').execute(i);
    validateV2Components(i.card.components);
    assert.equal(extractV2Text(i.card).includes(`<#${vc}>`), member === listener);
  }
});
