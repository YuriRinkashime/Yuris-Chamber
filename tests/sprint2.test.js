import test, { mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MessageFlags, Collection as DiscordCollection, PermissionFlagsBits as P } from 'discord.js';
import { MongoClient, Collection, Db } from 'mongodb';

for (const key of ['DISCORD_TOKEN', 'CLIENT_ID', 'MONGODB_URI', 'OWNER_IDS', 'OWNER_ID']) {
  delete process.env[key];
}
Object.assign(process.env, {
  LOG_TO_FILE: 'false', LOG_LEVEL: 'error', PREFIX: '!', MAINTENANCE_MODE: 'false', ALLOW_MEMORY_DB: '1',
});
const { logger } = await import('../src/utils/logger.js');
logger.silent = true; // Intentionally inject read and delivery failures.
const { MemoryStorage } = await import('../src/utils/memoryStorage.js');
const { extractV2Text, validateV2Components } = await import('../src/utils/componentsV2.js');
const { mongoDb } = await import('../src/utils/database/mongoDb.js');
const { db, getWelcomeConfig, saveWelcomeConfig } = await import('../src/utils/database.js');
const { getGuildConfig } = await import('../src/services/config/guildConfig.js');
const { generateCaseId } = await import('../src/utils/moderation.js');
const { addXp } = await import('../src/services/leveling/xpSystem.js');
const { createMockInteraction, supportsPrefixExecution } = await import('../src/utils/messageAdapter.js');
const { ResponseCoordinator } = await import('../src/utils/responseCoordinator.js');
const { getPending, setPending } = await import('../src/services/verifySessions.js');
const { default: verify } = await import('../src/interactions/buttons/verifyFlow.js');
const { default: prefix } = await import('../src/events/messageCreate.js');
const { default: slash } = await import('../src/events/interactionCreate.js');
const polls = await import('../src/services/pollService.js');
const { default: vote } = await import('../src/interactions/buttons/poll/poll_vote.js');
const { checkGiveaways, endSimpleGiveaway } = await import('../src/services/giveawayService.js');
const { checkBirthdays, validateBirthday } = await import('../src/services/birthdayService.js');
const command = async name => (await import('../src/commands/' + name + '.js')).default;
await db.initialize();
after(() => db.close());

async function counters(store) {
  const ids = await Promise.all(Array.from({ length: 40 }, () => generateCaseId({ db: store }, 'g')));
  assert.deepEqual(ids.sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i + 1));
}

test('Mongo distinguishes faults, misses and durable snapshots and uses atomic case counters', async t => {
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/offline';
  t.mock.method(MongoClient.prototype, 'connect', async function () {
    assert.equal(this.options.maxPoolSize, 5);
    assert.equal(this.options.serverSelectionTimeoutMS, 8_000);
    assert.equal(this.options.socketTimeoutMS, 20_000);
    assert.equal(this.options.maxIdleTimeMS, 60_000);
    return this;
  });
  t.mock.method(Db.prototype, 'command', async () => ({ ok: 1 }));
  t.mock.method(MongoClient.prototype, 'close', async () => {});
  let failure = true;
  const records = new Map();
  t.mock.method(Collection.prototype, 'findOne', async ({ _id }) => {
    if (failure) throw Error('read fault');
    return structuredClone(records.get(_id) ?? null);
  });
  t.mock.method(Collection.prototype, 'updateOne', async ({ _id }, update) => {
    if (failure) throw Error('write fault');
    records.set(_id, structuredClone(update.$set));
    return { acknowledged: true };
  });
  let count = 0;
  t.mock.method(Collection.prototype, 'findOneAndUpdate', async (_, update, options) => {
    assert.equal(options.returnDocument, 'after');
    assert.ok(options.upsert);
    count += update.$inc.value;
    return { value: count };
  });
  await mongoDb.connect();
  t.after(async () => {
    await mongoDb.close();
    delete process.env.MONGODB_URI;
  });
  await assert.rejects(mongoDb.get('x', { level: 0 }), /read fault/);
  failure = false;
  assert.deepEqual(await mongoDb.get('x', { level: 1 }), { level: 1 });
  assert.equal(await mongoDb.exists('x'), false);
  records.set('x', { value: { nested: [2] } });
  (await mongoDb.get('x')).nested.push(3);
  assert.deepEqual(await mongoDb.get('x'), { nested: [2] });
  const object = { nested: [4] };
  await mongoDb.set('x', object);
  object.nested.push(5);
  assert.deepEqual(await mongoDb.get('x'), { nested: [4] });
  failure = true;
  await assert.rejects(mongoDb.set('x', { nested: [6] }), /write fault/);
  failure = false;
  assert.deepEqual(await mongoDb.get('x'), { nested: [4] });
  await counters(mongoDb);

  // A different worker commits between the read and the conditional write.
  records.set('race', { revision: 1, value: [1] });
  const revisions = [];
  t.mock.method(Collection.prototype, 'updateOne', async (query, update) => {
    revisions.push(query.revision);
    if (query.revision === 1) {
      records.set('race', { revision: 2, value: [1, 2] });
      return { acknowledged: true, matchedCount: 0 };
    }
    assert.deepEqual(update.$set.value, [1, 2, 3]);
    return { acknowledged: true, matchedCount: 1 };
  });
  await mongoDb.updateAtomic('race', list => [...list, 3]);
  assert.deepEqual(revisions, [1, 2]);
  assert.deepEqual(await mongoDb.get('race'), [1, 2, 3]);
});

test('Memory mode preserves disabled commands, explicit empty welcomes and atomic IDs', async () => {
  assert.equal(db.getConnectionType(), 'memory');
  await db.set('guild:mem:config', { disabledCommands: { ping: true } });
  const config = await getGuildConfig({ db }, 'mem');
  config.disabledCommands.ping = false;
  assert.equal((await getGuildConfig({ db }, 'mem')).disabledCommands.ping, true);
  await assert.rejects(getGuildConfig({ db: { get: async () => { throw Error('offline'); } } }, 'mem'));
  const first = await getWelcomeConfig({ db }, 'mem');
  assert.equal(first.welcomeMessage, '');
  assert.equal(first.leaveMessage, '');
  assert.equal(first.welcomeConfigured, false);
  await saveWelcomeConfig({ db }, 'mem', { welcomeMessage: '' });
  const saved = await getWelcomeConfig({ db }, 'mem');
  assert.equal(saved.welcomeConfigured, true);
  assert.equal(saved.goodbyeConfigured, false);
  await counters(db);
});

test('Concurrent messages award XP once and a failed level read cannot overwrite progress', async () => {
  const store = new MemoryStorage();
  await store.set('guild:g:config', { leveling: { enabled: true, xpCooldown: 60 } });
  const key = 'guild:g:leveling:users:u';
  await store.set(key, { level: 8, totalXp: 800 });
  const award = () => addXp({ db: store }, { id: 'g' }, { user: { id: 'u' } }, 10);
  await Promise.all([award(), award()]);
  const saved = await store.get(key);
  assert.equal(saved.totalXp, 810);
  const get = store.get.bind(store);
  store.get = k => k === key ? Promise.reject(Error('offline')) : get(k);
  await assert.rejects(award());
  assert.deepEqual(await get(key), saved);
});

function interaction(extra = {}) {
  return {
    client: { db }, id: 'i', guildId: 'g', guild: { id: 'g', name: 'Guild' },
    channel: { id: 'c' }, channelId: 'c', user: { id: 'u', tag: 'Member' },
    options: {
      getUser: () => ({ id: 'target', tag: 'Target' }), getSubcommand: () => 'view',
      getSubcommandGroup: () => null, getInteger: () => null, getString: () => null,
    },
    reply: mock.fn(async () => {}), followUp: mock.fn(async () => {}),
    deferReply: mock.fn(async function () { this.deferred = true; }),
    editReply: mock.fn(async () => ({ createMessageComponentCollector: () => new EventEmitter() })),
    isChatInputCommand: () => true, isAutocomplete: () => false, ...extra,
  };
}

const adminInteraction = extra => interaction({ memberPermissions: new Set([P.Administrator]), ...extra });

test('Poll and maximal giveaway modals serialize within Discord limits and drafts are single use', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const maxId = { id: '9'.repeat(20) };
  const { consumeDraft } = await import('../src/commands/Fun/giveaway.js');
  for (const name of ['Utility/poll', 'Fun/giveaway']) {
    const cmd = await command(name);
    assert.equal(supportsPrefixExecution(cmd), false);
    const i = adminInteraction({
      options: {
        getChannel: () => maxId, getRole: () => maxId, getUser: () => maxId,
        getInteger: () => 1000, getBoolean: () => true, getString: k => k === 'style' ? 'both' : 'random',
      },
      showModal: mock.fn(),
    });
    await cmd.execute(i);
    const modal = i.showModal.mock.calls[0].arguments[0].toJSON();
    assert.equal(i.deferReply.mock.callCount(), 0);
    assert.ok(modal.custom_id.length <= 100);
    assert.equal(modal.components.length, 4);
    for (const row of modal.components) {
      assert.ok(row.label.length <= 45);
      assert.ok(row.component.custom_id.length <= 100);
    }
    if (name === 'Fun/giveaway') {
      i.customId = modal.custom_id;
      assert.equal(consumeDraft({ ...i, user: { id: 'other' } }), null);
      const draft = consumeDraft(i);
      assert.equal(draft.minLevel, 1000);
      assert.equal(draft.mentionUserId, maxId.id);
      assert.equal(consumeDraft(i), null);
      await cmd.execute(i);
      i.customId = i.showModal.mock.calls[1].arguments[0].toJSON().custom_id;
      now += 16 * 60_000;
      assert.equal(consumeDraft(i), null);
    }
  }
});

test('Staff views and birthday defer privately and reject prefix execution', async () => {
  await db.set('moderation_cases_list_g', [{ caseId: 1, action: 'Test', createdAt: Date.now() }]);
  for (const name of ['Moderation/usernotes', 'Moderation/cases', 'Moderation/warnings', 'Core/birthday']) {
    const cmd = await command(name);
    const i = name === 'Core/birthday' ? interaction() : adminInteraction();
    assert.equal(supportsPrefixExecution(cmd), false, name);
    await cmd.execute(i, {}, i.client);
    assert.equal(i.deferReply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral, name);
    assert.equal(i.reply.mock.callCount(), 0, name);
    assert.equal(i.editReply.mock.callCount(), 1, name);
  }
});

test('Channel allowlist gates prefix and slash dispatch, including ordinary text', async () => {
  const store = new MemoryStorage();
  const execute = mock.fn();
  const commands = new Map(['ping', 'valorant'].map(name => [name, { data: { name }, execute }]));
  const client = { db: store, commands, cooldowns: new Map() };
  await store.set('guild:g:config', { prefix: '?', leveling: { enabled: false } });
  const lock = await command('Moderation/channellock');
  await lock.execute(adminInteraction({
    client, options: { getSubcommand: () => 'set', getChannel: () => ({ id: 'c' }), getString: () => '/Ping' },
  }));
  const message = { client, author: { id: 'a' }, guild: { id: 'g' }, channel: { id: 'c' }, delete: mock.fn(async () => {}) };
  for (const content of ['?ping', '?valorant map', 'hello']) await prefix.execute({ ...message, content }, client);
  assert.equal(message.delete.mock.callCount(), 2);
  assert.equal(execute.mock.callCount(), 1);
  const allowed = interaction({ client, commandName: 'ping' });
  const denied = interaction({ client, commandName: 'valorant' });
  const deniedReply = denied.reply;
  await slash.execute(allowed, client);
  await slash.execute(denied, client);
  assert.equal(execute.mock.callCount(), 2);
  assert.equal(deniedReply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
});

test('Unlock restores inherited and explicit prior SendMessages overwrites', async () => {
  const unlock = await command('Moderation/unlock');
  const lock = await command('Moderation/lock');
  for (const previous of [null, true]) {
    const edit = mock.fn(async () => {});
    const overwrite = { allow: { has: () => previous === true }, deny: { has: () => true } };
    const channel = {
      id: 'c', permissionsFor: () => ({ has: () => true }),
      permissionOverwrites: { edit, cache: new Map([['g', overwrite]]) },
    };
    const guild = { id: 'g', roles: { everyone: { id: 'g' } } };
    await lock.execute(adminInteraction({ guild, channel }), {}, { db });
    await unlock.execute(adminInteraction({ guild, channel }), {}, { db });
    assert.deepEqual(edit.mock.calls.map(c => c.arguments[1].SendMessages), [false, previous]);
  }
});

test('Verification back navigation expires and missing Verified never reports success', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const i = interaction({
    member: { roles: { cache: new DiscordCollection() } },
    guild: { roles: { cache: new DiscordCollection() }, members: {} },
    update: mock.fn(), deferUpdate: mock.fn(),
  });
  const state = { age: 'a', gender: 'b', rank: 'c' };
  setPending(i, state);
  assert.deepEqual(getPending({ ...i, guildId: 'other' }), {});
  await verify.find(h => h.name === 'verify_back_rank').execute(i);
  assert.equal(getPending(i).rank, null);
  now += 16 * 60_000;
  assert.deepEqual(getPending(i), {});
  setPending(i, state);
  await verify.find(h => h.name === 'verify_confirm').execute(i);
  assert.equal(i.editReply.mock.callCount(), 0);
  assert.match(i.reply.mock.calls[0].arguments[0].content, /Verified role/);
});

test('Coordinator routes initial, deferred, subsequent and failed responses', async () => {
  for (const deferred of [false, true]) {
    const i = interaction({ deferred });
    const coordinator = ResponseCoordinator.attach(i);
    await coordinator.respond({ content: 'first' });
    await coordinator.respond({ content: 'second' });
    assert.equal(i.reply.mock.callCount(), Number(!deferred));
    assert.equal(i.editReply.mock.callCount(), Number(deferred));
    assert.equal(i.followUp.mock.callCount(), 1);
  }
  const i = interaction({ reply: async () => { throw Error('failed'); } });
  await assert.rejects(ResponseCoordinator.attach(i).respond({}));
  assert.ok(!i.replied);
});

test('Prefix options resolve before execution and omitted boolean remains null', async () => {
  const id = '1'.repeat(18);
  const item = { id, user: { id } };
  const manager = { fetch: async () => item };
  const guild = { id: 'g', roles: manager, channels: manager, members: manager };
  const options = [6, 7, 8, 5].map(type => ({ name: String(type), type }));
  const i = await createMockInteraction({ guild }, { name: 'sample', options }, ['<@' + id + '>', '<#' + id + '>', '<@&' + id + '>']);
  assert.ok(i.inGuild());
  assert.equal(i.options.getMember('6'), item);
  assert.equal(i.options.getUser('6'), item.user);
  assert.equal(i.options.getChannel('7'), item);
  assert.equal(i.options.getRole('8'), item);
  assert.equal(i.options.getBoolean('5'), null);
});

function discordFixture() {
  const edit = mock.fn(async () => {});
  const send = mock.fn(async () => ({ id: 'announcement' }));
  const channel = { isTextBased: () => true, messages: { fetch: async () => ({ edit }) }, send };
  const client = { db: new MemoryStorage(), channels: { fetch: async () => channel } };
  return { client, edit, send };
}

function poll() {
  return {
    id: 'p', guildId: 'g', channelId: 'c', messageId: 'm', question: 'Test?',
    displayStyle: 'text', endsAt: Date.now() + 60_000,
    options: [{ id: 3, label: 'A', votes: [] }, { id: 4, label: 'B', votes: [] }],
  };
}

test('Concurrent votes preserve style, stable IDs and one close after a stale edit', async () => {
  const { client, edit } = discordFixture();
  const original = poll();
  await polls.savePoll(client, original);
  const votes = ['a', 'b'].map(id => interaction({
    client, user: { id }, customId: 'poll_vote:p:3', deferUpdate: mock.fn(),
  }));
  await Promise.all(votes.map(i => vote.execute(i, client)));
  for (const i of votes) {
    assert.equal(i.deferUpdate.mock.callCount(), 1);
    assert.equal(i.reply.mock.callCount(), 0);
    const updatedPayload = i.editReply.mock.calls[0].arguments[0];
    assert.equal(updatedPayload.flags, MessageFlags.IsComponentsV2);
    assert.equal('embeds' in updatedPayload, false);
    validateV2Components(updatedPayload.components);
  }
  const result = await polls.applyPollEdit(client, original, { optionsText: 'B|Renamed' });
  assert.equal(result.poll.options[1].id, 3);
  assert.deepEqual(result.poll.options[1].votes.sort(), ['a', 'b']);
  await Promise.all([polls.endPoll(client, original), polls.endPoll(client, original)]);
  assert.equal(edit.mock.callCount(), 2); // one edit, one close
  const closed = await polls.getPoll(client, 'p');
  assert.equal(closed.resolvedWinner, 'Renamed');
  assert.equal(closed.ended, true);
  await vote.execute(votes[0], client);
  assert.equal(votes[0].followUp.mock.callCount(), 1);
  assert.deepEqual(await polls.getPoll(client, 'p'), closed);
});

test('Poll close retains transient failures and purges only confirmed Discord deletion', async () => {
  for (const code of [50013, 10003, 10008]) {
    const { client, edit } = discordFixture();
    const fetch = client.channels.fetch;
    client.channels.fetch = async () => { throw Object.assign(Error('unavailable'), { code }); };
    await polls.savePoll(client, poll());
    await polls.endPoll(client, poll());
    const record = await polls.getPoll(client, 'p');
    if (code === 50013) {
      assert.equal(record.deliveryPending, true);
      client.channels.fetch = fetch;
      await polls.checkPolls(client);
      assert.equal(edit.mock.callCount(), 1);
      assert.equal((await polls.getPoll(client, 'p')).deliveryPending, false);
    } else assert.equal(record, null);
  }
});

test('Giveaway timer and scanner share a claim and retry the same winners', async () => {
  const { client, send } = discordFixture();
  const fetch = client.channels.fetch;
  const key = 'giveaway:test';
  await client.db.set(key, {
    id: 'test', guildId: 'g', channelId: 'c', messageId: 'm', prize: 'Badge',
    entrants: ['a', 'b'], winners: 1, endsAt: Date.now() - 1,
  });
  client.channels.fetch = async () => { throw Error('offline'); };
  await assert.rejects(endSimpleGiveaway(client, 'test'));
  const pending = await client.db.get(key);
  assert.equal(pending.deliveryPending, true);
  assert.equal(pending.winnerIds.length, 1);
  client.channels.fetch = fetch;
  await Promise.all([checkGiveaways(client), endSimpleGiveaway(client, 'test')]);
  const done = await client.db.get(key);
  assert.deepEqual(done.winnerIds, pending.winnerIds);
  assert.equal(done.deliveryPending, false);
  assert.equal(send.mock.callCount(), 1);
});

test('Birthday tracking uses local dates, checks exact age and expires the granted role', async () => {
  const store = new MemoryStorage();
  const roles = { cache: new Map(), add: mock.fn(), remove: mock.fn() };
  const guild = { members: { fetch: async () => ({ roles }) } };
  const client = { db: store, guilds: { cache: new Map([['g', guild]]) } };
  await store.set('guild:g:config', { birthdayTimezone: 'Asia/Manila', birthdayRoleId: 'role' });
  await store.set('guild:g:birthdays', { u: { month: 1, day: 2 } });
  assert.equal(validateBirthday(1, 3, 2013, { year: 2026, month: 1, day: 2 }).isValid, false);
  for (const hour of [22, 23]) await checkBirthdays(client, new Date(Date.UTC(2026, 0, 1, hour)));
  assert.equal(roles.add.mock.callCount(), 1);
  await store.delete('guild:g:birthdays');
  await checkBirthdays(client, new Date(Date.UTC(2026, 0, 2, 16)));
  assert.equal(roles.remove.mock.calls[0].arguments[0], 'role');
});

test('Say modal denies missing channel authority and suppresses mass mentions', async () => {
  const { default: say } = await import('../src/interactions/modals/say_modal.js');
  const send = mock.fn(async () => ({ url: 'sent' }));
  let canSend = false;
  const channel = {
    send, isTextBased: () => true,
    permissionsFor: () => ({ has: flags => canSend && flags !== P.MentionEveryone }),
  };
  const current = () => adminInteraction({
    customId: 'say_modal:c', member: {}, guild: { members: { me: {} }, channels: { fetch: async () => channel } },
    fields: { getTextInputValue: name => name === 'content' ? '@everyone' : '' },
  });
  await say.execute(current());
  assert.equal(send.mock.callCount(), 0);
  canSend = true;
  await say.execute(current());
  assert.deepEqual(send.mock.calls[0].arguments[0].allowedMentions.parse, ['users']);
});

test('Legacy migration does not replace a concurrent canonical level update', async () => {
  const { getUserLevelData } = await import('../src/services/leveling/leveling.js');
  const store = new MemoryStorage();
  const key = 'guild:g:leveling:users:u';
  const get = store.get.bind(store);
  store.get = async name => {
    if (name === 'g:leveling:users:u') {
      await store.set(key, { level: 12, totalXp: 1234 });
      return { level: 2 };
    }
    return get(name);
  };
  assert.equal((await getUserLevelData({ db: store }, 'g', 'u')).level, 12);
  assert.equal((await get(key)).totalXp, 1234);
});

test('Legacy guild giveaways use the same claim for manual and scheduled close', async () => {
  const { endGiveaway } = await import('../src/services/giveawayService.js');
  const { client, send } = discordFixture();
  const key = 'guild:g:giveaways';
  const g = { channelId: 'c', messageId: 'm', prize: 'Badge', participants: ['a'], endsAt: Date.now() - 1 };
  await client.db.set(key, { m: g });
  await Promise.all([endGiveaway(client, g, 'g', 'u'), checkGiveaways(client)]);
  const stored = (await client.db.get(key)).m;
  assert.deepEqual(stored.winnerIds, ['a']);
  assert.equal(stored.deliveryPending, false);
  assert.equal(send.mock.callCount(), 1);
});

test('Failed poll and giveaway persistence removes the published message', async () => {
  for (const [name, modalName] of [['Utility/poll', 'poll_modal'], ['Fun/giveaway', 'giveaway_modal']]) {
    const remove = mock.fn(async () => {});
    const channel = {
      id: 'c', isTextBased: () => true,
      send: async () => ({ id: 'm', delete: remove }),
    };
    const fields = { prize: 'Badge', winners: '1', duration: '1h', question: 'Test?', options: 'A|B', minutes: '60' };
    const i = interaction({
      guild: { channels: { cache: new Map([['c', channel]]) } },
      memberPermissions: { has: () => true },
      client: { db: { updateAtomic: async () => { throw Error('offline'); } } },
      fields: { getTextInputValue: key => fields[key] ?? '' },
      options: { getChannel: () => channel, getInteger: () => 0, getUser: () => null,
        getRole: () => null, getString: () => null, getBoolean: () => false },
      showModal: modal => { i.customId = modal.toJSON().custom_id; },
    });
    await (await command(name)).execute(i);
    const { default: modal } = await import('../src/interactions/modals/' + modalName + '.js');
    if (modalName === 'giveaway_modal') await assert.rejects(modal.execute(i), /offline/);
    else await modal.execute(i);
    assert.equal(remove.mock.callCount(), 1);
  }
});

test('Role hierarchy and revoked warning authority block destructive actions', async () => {
  const role = { id: 'r', position: 5, delete: mock.fn() };
  const actor = { roles: { highest: { position: 5 } }, permissions: { has: () => true } };
  const me = { ...actor, roles: { highest: { position: 10 } } };
  const i = interaction({ guild: { members: { me } }, member: actor, options: { getRole: () => role } });
  await (await command('Roles/deleterole')).execute(i);
  assert.equal(role.delete.mock.callCount(), 0);
  const { warningClearAllHandler, warningClearConfirmModalHandler } = await import('../src/handlers/warningHandlers.js');
  const warning = interaction({
    customId: 'warning_clear_all:target:u', memberPermissions: { has: () => false },
    showModal: mock.fn(), fields: { getTextInputValue: mock.fn(() => 'DELETE') },
  });
  await warningClearAllHandler.execute(warning, warning.client);
  assert.equal(warning.showModal.mock.callCount(), 0);
  warning.customId = 'warning_clear_confirm_modal:target:u';
  await warningClearConfirmModalHandler(warning, warning.client);
  assert.equal(warning.fields.getTextInputValue.mock.callCount(), 0);
  assert.equal(warning.reply.mock.callCount(), 2);
});

test('Configured goodbye renders a V2 card with formatted text and safe mentions', async () => {
  const { default: leave } = await import('../src/events/guildMemberRemove.js');
  const send = mock.fn();
  const channel = { send, isTextBased: () => true, permissionsFor: () => ({ has: () => true }) };
  const client = { db: new MemoryStorage() };
  const guild = { id: 'g', name: 'Guild', members: { me: {} }, channels: { cache: new Map([['c', channel]]) } };
  await saveWelcomeConfig(client, 'g', {
    goodbyeEnabled: true, goodbyeChannelId: 'c', goodbyeStyle: 'text', leaveMessage: 'Bye {user.tag}',
  });
  await leave.execute({ client, guild, user: { tag: 'Member' } });
  const sent = send.mock.calls[0].arguments[0];
  assert.equal(sent.flags, MessageFlags.IsComponentsV2);
  assert.equal('content' in sent || 'embeds' in sent, false);
  validateV2Components(sent.components);
  assert.match(extractV2Text(sent), /Bye Member/);
  assert.deepEqual(sent.allowedMentions, { parse: [] });
});

test('Expiring stores bound cardinality and sweep replaced sessions by current expiry', async () => {
  const { ExpiringMap } = await import('../src/utils/expiringMap.js');
  const map = new ExpiringMap(2);
  const now = Date.now();
  map.set('a', now + 1000).set('b', now + 1000).set('c', now + 1000);
  assert.equal(map.size, 2);
  assert.equal(map.has('a'), false);
  map.set('b', { expiresAt: now + 3000 });
  map.sweep(now + 2000);
  assert.deepEqual([...map.keys()], ['b']);
});

test('Verification checks the refreshed roles before reporting success', async () => {
  const state = { age: '13-17', gender: 'Male', rank: 'Iron' };
  const cache = new DiscordCollection([...Object.values(state), 'Verified'].map(name =>
    [name, { id: name, name, position: 1 }]));
  for (const complete of [false, true]) {
    const guild = {
      roles: { cache },
      members: {
        me: { permissions: { has: () => true }, roles: { highest: { position: 10 } } },
        fetch: async options => {
          assert.equal(options.force, true);
          const final = new DiscordCollection(cache);
          if (!complete) final.delete('Verified');
          return { roles: { cache: final } };
        },
      },
    };
    const i = interaction({
      guild, member: { guild, id: 'u', roles: { cache: new DiscordCollection(), add: mock.fn() } },
      deferUpdate: async function () { this.deferred = true; },
    });
    setPending(i, state);
    await verify.find(h => h.name === 'verify_confirm').execute(i);
    assert.equal(i.member.roles.add.mock.callCount(), 4);
    assert.equal(i.editReply.mock.callCount(), Number(complete));
    if (!complete) assert.match(i.followUp.mock.calls[0].arguments[0].content, /incomplete/);
  }
});

test('Absent-member bans check individual actor permissions and reject fetch failures', async () => {
  const { ModerationService } = await import('../src/services/moderation/moderationService.js');
  const ban = mock.fn();
  let code = 10007;
  const guild = {
    id: 'g', ownerId: 'owner', client: { db },
    members: { ban, fetch: async () => { throw Object.assign(Error('fetch'), { code }); } },
  };
  const flags = new Set([P.BanMembers]);
  const moderator = { id: 'staff', user: { tag: 'Staff' }, permissions: { has: flag => flags.has(flag) } };
  const attempt = () => ModerationService.banUser({ guild, moderator, user: { id: 'target', tag: 'Target' } });
  await assert.rejects(attempt());
  flags.add(P.ManageGuild);
  code = 50013;
  await assert.rejects(attempt());
  assert.equal(ban.mock.callCount(), 0);
  code = 10007;
  await attempt();
  assert.equal(ban.mock.callCount(), 1);
});
