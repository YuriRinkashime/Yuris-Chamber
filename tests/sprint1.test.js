import test, { before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, MessageFlags } from 'discord.js';
import { MongoClient, Db, Collection } from 'mongodb';

// Isolate the suite from deployment credentials and fail on accidental startup.
for (const key of ['DISCORD_TOKEN', 'CLIENT_ID', 'OWNER_IDS', 'OWNER_ID', 'MONGODB_URI']) {
  delete process.env[key];
}
Object.assign(process.env, {
  LOG_TO_FILE: 'false', LOG_LEVEL: 'error', PREFIX: '!',
  MAINTENANCE_MODE: 'true', MAINTENANCE_MESSAGE: 'From environment',
});

const offline = () => { throw new Error('Unexpected network connection'); };
const login = mock.method(Client.prototype, 'login', offline);
const connect = mock.method(MongoClient.prototype, 'connect', offline);
after(() => {
  mock.restoreAll();
  assert.equal(login.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

const src = fileURLToPath(new URL('../src/', import.meta.url));
const files = (await readdir(src, { recursive: true })).filter(file => file.endsWith('.js'));
const source = file => readFile(path.join(src, file), 'utf8');
const modules = new Map();

before(async () => {
  for (const file of files) {
    const exports = await import(pathToFileURL(path.join(src, file)).href);
    modules.set(file.split(path.sep).join('/'), exports);
  }
});

test('Import every source module offline', t => {
  assert.ok(modules.has('app.js'));
  assert.equal(modules.size, files.length);
  assert.equal(modules.get('utils/logger.js').logger.transports.length, 1);
  assert.equal(login.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
  t.diagnostic(files.length + ' source modules imported');
});

test('Event and component loaders register the active handlers offline', async () => {
  const client = Object.assign(new EventEmitter(), {
    buttons: new Map(), modals: new Map(), selectMenus: new Map(),
  });
  await modules.get('handlers/loaders/events.js').default(client);
  await modules.get('handlers/loaders/interactions.js').default(client);
  assert.equal(client.eventNames().length, files.filter(file => file.startsWith('events' + path.sep)).length);
  for (const name of ['interactionCreate', 'messageCreate', 'guildCreate', 'clientReady']) {
    assert.equal(client.listenerCount(name), 1);
  }
  assert.ok(client.buttons.has('verify_confirm'));
  assert.ok(client.selectMenus.has('verify_age'));
  assert.ok(client.modals.has('say_modal'));
});

function checkOptions(options) {
  const seen = new Set();
  for (const option of options) {
    assert.match(option.name, /^[-_\p{L}\p{N}]{1,32}$/u);
    assert.equal(option.name, option.name.toLowerCase());
    assert.ok(option.description.trim() && option.description.length <= 100, option.name);
    assert.ok(!seen.has(option.name), 'Duplicate name ' + option.name);
    seen.add(option.name);
    if (option.options) {
      assert.ok(option.options.length <= 25);
      checkOptions(option.options);
    }
  }
}

test('Load and serialize every slash command with valid, unique names and descriptions', async t => {
  const { loadCommands } = modules.get('handlers/loaders/commandLoader.js');
  const commands = await loadCommands({});
  assert.equal(commands.size, files.filter(file => file.startsWith('commands' + path.sep)).length);
  assert.ok(commands.has('owner'));
  checkOptions([...commands.values()].map(command => command.data.toJSON()));
  t.diagnostic(commands.size + ' slash commands validated');
});

test('Global registration makes one complete PUT and rejects incomplete or invalid registries', async () => {
  const { loadCommands, registerCommands } = modules.get('handlers/loaders/commandLoader.js');
  const put = mock.fn();
  const client = { rest: { put } };
  const register = () => registerCommands(client, { clientId: '123' });
  await assert.rejects(register, /Incomplete/);
  const commands = await loadCommands(client);
  const ping = commands.get('ping');
  commands.delete('ping');
  await assert.rejects(register, /Incomplete/);
  commands.set('ping', { ...ping, execute: null });
  await assert.rejects(register, /execute/);
  assert.equal(put.mock.callCount(), 0);
  commands.set('ping', ping);
  await register();
  assert.equal(put.mock.callCount(), 1);
  const [route, payload] = put.mock.calls[0].arguments;
  assert.equal(route, '/applications/123/commands');
  assert.equal(payload.body.length, commands.size);
});

test('Owner parsing trims comma-separated IDs, prefers OWNER_IDS and falls back to OWNER_ID', async () => {
  const { isOwner } = modules.get('config/bot.js');
  assert.equal(isOwner(''), false);
  assert.equal(isOwner(undefined), false);
  process.env.OWNER_ID = ' 333 ';
  assert.ok(isOwner('333'));
  process.env.OWNER_IDS = ' 111 , ,222, ';
  assert.ok(isOwner('111'));
  assert.ok(isOwner('222'));
  assert.equal(isOwner('333'), false);
  assert.equal(isOwner('11'), false);
  process.env.OWNER_IDS = ' , ';
  assert.ok(isOwner('333'));
  const status = await source('commands/Core/status.js');
  assert.doesNotMatch(status, /\d{17,20}/);
  assert.match(status, /isOwner\(interaction\.user\.id\)/);
});

test('Deleted files, stale references and forbidden lockfile packages are absent', async () => {
  // Include non-imported stubs as well as removed services.
  const removed = new Set([
    'server.js',
    'services/aiService.js',
    'services/dmAiContext.js',
    'services/dmInboxService.js',
    'commands/Core/aimodel.js',
    'commands/Core/prompt.js',
    'commands/Core/dashboard.js',
    'commands/Core/cleardms.js',
    'interactions/buttons/dm/dmReply.js',
    'interactions/buttons/dm/dm_page.js',
    'interactions/modals/dm_modal.js',
    'utils/logBuffer.js',
    'commands/Core/modules/commands_dashboard.js',
    'commands/valorant/login.js',
    'config/database/postgres.js',
    'config/database/schemaVersion.js',
    'events/channelDelete.js',
    'handlers/calculateModals.js',
    'handlers/giveawayButtons.js',
    'handlers/interactionHandlers/reactionRolesSelectMenu.js',
    'handlers/loggingButtons.js',
    'handlers/verificationButtons.js',
    'handlers/wipedataButtons.js',
    'interactions/buttons/logging/logging.js',
    'interactions/buttons/verification/verification.js',
    'interactions/buttons/verify/start_verify.js',
    'interactions/buttons/wipedata/wipedata.js',
    'interactions/modals/calculate/calculate.js',
    'interactions/modals/config/config_modal.js',
    'interactions/selectMenus/logging/logging.js',
    'interactions/selectMenus/reactionRoles/reaction_roles.js',
    'services/config/configService.js',
    'services/reactionRoleService.js',
    'services/serverstatsService.js',
    'services/verificationService.js',
    'utils/applicationModal.js',
    'utils/collectorComponents.js',
    'utils/commandPipeline.js',
    'utils/dashboardSession.js',
    'utils/database/keyParser.js',
    'utils/database/tickets.js',
    'utils/helpers.js',
    'utils/interactionValidator.js',
    'utils/logging/loggingUi.js',
    'utils/safeMathParser.js',
    'utils/sqlIdentifiers.js',
    'services/panelHealthService.js',
    'utils/panelStatus.js',
  ]);
  for (const file of files) {
    assert.ok(!removed.has(file.split(path.sep).join('/')), file);
    const text = await source(file);
    assert.doesNotMatch(text, /server\.js|aiService|dmInboxService|postgres|\bpg\b|\bsql\b|titan|dashboard|dmAiContext/i, file);
    for (const match of text.matchAll(/(?:from\s*|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      if (!specifier.startsWith('.')) continue;
      const target = path.normalize(path.join(path.dirname(file), specifier));
      assert.ok(files.includes(target), file + ' -> ' + target);
    }
  }
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url)));
  assert.equal(lock.name, 'yuris-chamber');
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.match(lock.packages['node_modules/mongodb'].version, /^7\./);
  for (const name of Object.keys(lock.packages)) {
    assert.doesNotMatch(name, /node_modules\/(pg|riffy|express|axios)$/);
  }
});

test('Zod 4 validates record values and nested command inputs and preserves guild settings', () => {
  const { validateGuildConfigOrThrow, EconomyDataSchema } = modules.get('utils/schemas.js');
  const { validateChatInputPayloadOrThrow } = modules.get('utils/commandInputValidation.js');
  const settings = {
    disabledCommands: { ping: true }, disabledCategories: { fun: false },
    logging: { enabledEvents: { ban: true } }, leveling: { enabled: false },
  };
  const saved = validateGuildConfigOrThrow(settings);
  assert.deepEqual(saved.disabledCommands, settings.disabledCommands);
  assert.deepEqual(saved.disabledCategories, settings.disabledCategories);
  assert.deepEqual(saved.logging.enabledEvents, settings.logging.enabledEvents);
  assert.deepEqual(saved.leveling, settings.leveling);
  assert.throws(() => validateGuildConfigOrThrow({ disabledCommands: { ping: 'true' } }), /Invalid/);
  const data = EconomyDataSchema.parse({ inventory: { item: 2 }, cooldowns: { work: 1 } });
  assert.equal(data.inventory.item, 2);
  assert.equal(data.cooldowns.work, 1);
  assert.equal(EconomyDataSchema.safeParse({ cooldowns: { work: -1 } }).success, false);
  const option = { name: 'enabled', type: 5, value: false };
  const input = { commandName: 'owner', options: { data: [{ name: 'maintenance', type: 1, options: [option] }] } };
  assert.equal(validateChatInputPayloadOrThrow(input).options[0].options[0].value, false);
  option.value = {};
  assert.throws(() => validateChatInputPayloadOrThrow(input), /Invalid/);
});

async function fixture() {
  process.env.OWNER_IDS = '111';
  const { MemoryStorage } = modules.get('utils/memoryStorage.js');
  const client = { db: new MemoryStorage(), cooldowns: new Map(), shutdown: mock.fn() };
  await modules.get('handlers/loaders/commandLoader.js').loadCommands(client);
  return client;
}

function interaction(client, action, { id = '111', enabled = false, command = 'ping', message } = {}) {
  return {
    id: 'test', commandName: 'owner', client, user: { id }, guildId: 'one', guild: { id: 'one' },
    isChatInputCommand: () => true, isAutocomplete: () => false,
    options: {
      getSubcommandGroup: () => null, getSubcommand: () => action,
      getBoolean: () => enabled, getString: name => name === 'command' ? command : message,
    },
    reply: mock.fn(), deferReply: mock.fn(), editReply: mock.fn(),
  };
}

test('Owner controls deny non-owners, reply privately and restrict toggles to the current guild', async () => {
  const client = await fixture();
  const owner = client.commands.get('owner');
  const { isCommandEnabled } = modules.get('services/commandAccessService.js');
  assert.equal(modules.get('utils/messageAdapter.js').supportsPrefixExecution(owner), false);
  for (const action of ['maintenance', 'toggle', 'shutdown']) {
    const denied = interaction(client, action, { id: '222' });
    await owner.execute(denied);
    assert.equal(denied.reply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
  }
  assert.equal(client.shutdown.mock.callCount(), 0);
  assert.deepEqual(await client.db.list(''), []);
  for (const enabled of [false, true]) {
    const toggle = interaction(client, 'toggle', { enabled });
    await owner.execute(toggle);
    assert.equal(toggle.deferReply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
    assert.equal(await isCommandEnabled(client, 'one', 'ping'), enabled);
    assert.equal(await isCommandEnabled(client, 'two', 'ping'), true);
  }
  const protectedCommand = interaction(client, 'toggle', { command: 'owner' });
  await owner.execute(protectedCommand);
  assert.match(protectedCommand.reply.mock.calls[0].arguments[0].content, /protected/);
  const shutdown = interaction(client, 'shutdown');
  client.db = null;
  await modules.get('events/interactionCreate.js').default.execute(shutdown, client);
  assert.equal(shutdown.reply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
  assert.equal(client.shutdown.mock.callCount(), 1);
});

test('Owners bypass maintenance on slash and prefix paths and saved false overrides the environment', async () => {
  const client = await fixture();
  const settings = modules.get('services/runtimeSettings.js');
  const slash = modules.get('events/interactionCreate.js').default;
  const prefix = modules.get('events/messageCreate.js').default;
  await client.db.set('guild:one:config', { leveling: { enabled: false }, disabledCategories: { core: true } });
  await settings.loadRuntimeSettings(client);
  assert.equal(settings.isMaintenanceModeRuntime(), true);
  const off = interaction(client, 'maintenance');
  await slash.execute(off, client);
  assert.equal(off.deferReply.mock.calls[0].arguments[0].flags, MessageFlags.Ephemeral);
  assert.equal(settings.isMaintenanceModeRuntime(), false);
  await settings.loadRuntimeSettings(await fixture());
  assert.equal(settings.isMaintenanceModeRuntime(), true);
  await settings.loadRuntimeSettings(client);
  assert.equal(settings.isMaintenanceModeRuntime(), false);
  await slash.execute(interaction(client, 'maintenance', { enabled: true, message: 'Back soon' }), client);
  assert.equal(settings.isMaintenanceModeRuntime(), true);
  const blocked = interaction(client, 'shutdown', { id: '222' });
  await slash.execute(blocked, client);
  assert.equal(blocked.reply.mock.calls[0].arguments[0].content, 'Back soon');
  assert.equal(client.shutdown.mock.callCount(), 0);
  await client.db.set('guild:one:config', { leveling: { enabled: false } });
  client.ws = { ping: 42 };
  const edit = mock.fn();
  const send = mock.fn(async () => ({ edit }));
  for (const id of ['222', '111']) {
    await prefix.execute({
      client, guild: { id: 'one' }, content: '!ping', author: { id }, channel: { id: 'channel', send },
    }, client);
  }
  assert.equal(send.mock.callCount(), 2);
  assert.equal(send.mock.calls[0].arguments[0].embeds[0].data.description, 'Back soon');
  assert.equal(send.mock.calls[1].arguments[0].content, 'Pinging...');
  assert.equal(edit.mock.calls[0].arguments[0].embeds[0].data.title, 'Pong!');
  await assert.rejects(settings.saveRuntimeSettings({ db: { set: async () => false } }, { maintenanceMode: false }));
  assert.equal(settings.isMaintenanceModeRuntime(), true);
});

test('MongoDB v7 accepts the store options and CRUD calls, and close clears cached values', async t => {
  const { mongoDb } = modules.get('utils/database/mongoDb.js');
  const { db } = modules.get('utils/database/wrapper.js');
  process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/offline';
  // Use the real driver constructors; replace only the network operations.
  const fakeConnect = t.mock.method(MongoClient.prototype, 'connect', async function () { return this; });
  const ping = t.mock.method(Db.prototype, 'command', async () => ({ ok: 1 }));
  const close = t.mock.method(MongoClient.prototype, 'close', async () => {});
  const update = t.mock.method(Collection.prototype, 'updateOne', async () => ({ acknowledged: true }));
  const remove = t.mock.method(Collection.prototype, 'deleteOne', async () => ({ deletedCount: 1 }));
  t.mock.method(Collection.prototype, 'findOne', async () => ({ value: 4 }));
  t.mock.method(Collection.prototype, 'find', () => ({
    project: () => ({ toArray: async () => [{ _id: 'a.b' }] }),
  }));
  await db.initialize();
  assert.equal(fakeConnect.mock.callCount(), 1);
  assert.equal(ping.mock.calls[0].this.databaseName, 'offline');
  assert.equal(await db.get('a.b'), 4);
  await db.set('a.b', 5);
  assert.equal(update.mock.calls[0].arguments[2].upsert, true);
  assert.equal(await db.get('a.b'), 5);
  assert.deepEqual(await db.list('a.'), ['a.b']);
  await db.delete('other');
  assert.deepEqual(remove.mock.calls[0].arguments[0], { _id: 'other' });
  await db.close();
  assert.equal(close.mock.callCount(), 1);
  assert.equal(await mongoDb.get('a.b'), null);
  delete process.env.MONGODB_URI;
});

test('Shutdown waits for cron, Discord and database cleanup once and preserves fatal exit status', async () => {
  const Bot = modules.get('app.js').default;
  for (const [reason, code] of [['SIGINT', 0], ['SIGTERM', 0], ['OWNER', 0], ['uncaughtException', 1]]) {
    const calls = [];
    const stop = label => async () => {
      await new Promise(resolve => setImmediate(resolve));
      calls.push(label);
    };
    const bot = new Bot({ exit: status => calls.push(status) });
    bot.jobs.push({ stop: stop('cron') });
    bot.destroy = stop('discord');
    bot.db = { close: stop('mongo') };
    await Promise.all([bot.shutdown(reason, code), bot.shutdown('SIGINT')]);
    assert.deepEqual(calls, ['cron', 'discord', 'mongo', code]);
  }
});
