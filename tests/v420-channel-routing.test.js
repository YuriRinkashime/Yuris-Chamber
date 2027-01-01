import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  ChannelType,
  Client,
  Collection,
  ComponentType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from 'discord.js';
import { MongoClient } from 'mongodb';
import cron from 'node-cron';

// Keep suite 100% offline.
for (const key of ['DISCORD_TOKEN', 'CLIENT_ID', 'OWNER_IDS', 'OWNER_ID', 'MONGODB_URI', 'HENRIK_API_KEY']) {
  delete process.env[key];
}
Object.assign(process.env, { LOG_TO_FILE: 'false', LOG_LEVEL: 'error', MAINTENANCE_MODE: '0', NODE_ENV: 'test' });

const offline = () => { throw new Error('Unexpected live network call in offline test'); };
const loginMock = mock.method(Client.prototype, 'login', offline);
const mongoMock = mock.method(MongoClient.prototype, 'connect', offline);

after(() => {
  mock.restoreAll();
  assert.equal(loginMock.mock.callCount(), 0);
  assert.equal(mongoMock.mock.callCount(), 0);
});

import YurisChamber from '../src/app.js';
import channelrulesCommand from '../src/commands/Utility/channelrules.js';
import lfgCommand from '../src/commands/valorant/lfg.js';
import ranklinkCommand from '../src/commands/valorant/ranklink.js';
import interactionCreate from '../src/events/interactionCreate.js';
import { loadCommands } from '../src/handlers/loaders/commandLoader.js';
import loadInteractions from '../src/handlers/loaders/interactions.js';
import verifyButtons from '../src/interactions/buttons/verifyFlow.js';
import {
  addCategoryChannelRule,
  addCommandChannelRule,
  buildChannelRulesViewPayload,
  evaluateChannelRule,
  getChannelRules,
  setVoiceMusicAllowed,
} from '../src/services/channelRules.js';
import { inferLfgMode, partyCard } from '../src/services/lfg.js';
import {
  RANK_AUTOSYNC_BATCH_LIMIT,
  RANK_AUTOSYNC_STALE_MS,
  RANKLINK_BUTTON_IDS,
  RANKLINK_MODAL_ID,
  buildRankHubPayload,
  buildRankLinkModal,
  getGuildAutoSyncEnabled,
  runRankAutoSync,
} from '../src/services/rankLinkService.js';
import { createValorantApi } from '../src/services/valorantApi.js';
import { setPending } from '../src/services/verifySessions.js';
import {
  V2_LIMITS,
  countV2Components,
  countV2TextChars,
  extractV2InteractiveComponents,
  extractV2Text,
  validateV2Components,
} from '../src/utils/componentsV2.js';
import { getChannelRulesKey, getRankLinkKey } from '../src/utils/database/keys.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';

const perms = (...bits) => new PermissionsBitField(bits);

test('v4.2.0 | /channelrules enforces command/category precedence, bypasses, voice-chat music, deleted channels, and ephemeral redirects', async (t) => {
  const db = new MemoryStorage();
  const channels = new Collection([
    ['ch-general', { id: 'ch-general', name: 'general', isVoiceBased: () => false }],
    ['ch-music', { id: 'ch-music', name: 'music-requests', isVoiceBased: () => false }],
    ['ch-play-only', { id: 'ch-play-only', name: 'play-only', isVoiceBased: () => false }],
    ['ch-valo', { id: 'ch-valo', name: 'valorant', isVoiceBased: () => false }],
    ['ch-vc', { id: 'ch-vc', name: 'Squad VC 1', isVoiceBased: () => true }],
  ]);
  const guild = {
    id: 'guild-rules',
    name: 'BANORANT PH',
    ownerId: 'guild-owner',
    channels: { cache: channels },
    members: { me: { id: 'bot', permissions: perms(P.Administrator) } },
  };
  const client = {
    db,
    cooldowns: new Map(),
    buttons: new Map(),
    selectMenus: new Map(),
    modals: new Map(),
    guilds: { cache: new Collection([[guild.id, guild]]) },
    music: { configured: true, useable: true, getPlayer: () => null },
  };
  await loadCommands(client);

  // Command metadata is guild-only and gated to Administrator
  const cmdJson = channelrulesCommand.data.toJSON();
  assert.deepEqual(cmdJson.contexts, [InteractionContextType.Guild]);
  assert.equal(cmdJson.default_member_permissions, String(P.Administrator));

  // Autocomplete lists matching command names
  const autoChoices = await channelrulesCommand.autocomplete(
    { options: { getFocused: () => 'play' } },
    client,
  );
  assert.ok(autoChoices.some((c) => c.value === 'play'));
  assert.ok(autoChoices.length <= 25);

  const runRuleCmd = async (sub, args = {}, { userId = 'admin-1', permissions = perms(P.Administrator) } = {}) => {
    const i = {
      client,
      guild,
      guildId: guild.id,
      user: { id: userId, tag: 'Admin#0001' },
      member: { id: userId, permissions, roles: { cache: new Collection() } },
      memberPermissions: permissions,
      options: {
        getSubcommand: () => sub,
        getString: (k) => args[k] ?? null,
        getChannel: (k) => args[k] ?? null,
        getBoolean: (k) => args[k] ?? null,
      },
      async deferReply(p) { this.deferred = true; this.deferFlags = p?.flags; },
      async editReply(p) { this.edited = p; return p; },
    };
    const res = await channelrulesCommand.execute(i);
    assert.equal(i.deferFlags, MessageFlags.Ephemeral);
    return res;
  };

  // Non-admin denied
  const denied = await runRuleCmd('view', {}, { userId: 'member-1', permissions: perms() });
  assert.match(denied.content, /Manage Server|Administrator/);

  // Configure category rule for music -> ch-music, and command rule for play -> ch-play-only
  await runRuleCmd('set-category', { category: 'music', channel: channels.get('ch-music') });
  await runRuleCmd('set-command', { command: 'play', channel: channels.get('ch-play-only') });
  await runRuleCmd('set-category', { category: 'valorant', channel: channels.get('ch-valo') });

  // View returns a validated Components V2 card
  const viewPayload = await runRuleCmd('view');
  assert.equal(viewPayload.flags, MessageFlags.IsComponentsV2);
  validateV2Components(viewPayload.components);
  assert.ok(countV2Components(viewPayload.components) <= V2_LIMITS.MAX_COMPONENTS);
  assert.ok(countV2TextChars(viewPayload.components) <= V2_LIMITS.MAX_TEXT_DISPLAY_CHARS);
  const viewText = extractV2Text(viewPayload);
  assert.match(viewText, /Music in Voice Chats:\*\* Enabled/);
  assert.match(viewText, /<#ch-music>/);
  assert.match(viewText, /`\/play` → <#ch-play-only>/);

  // Precedence: command-specific rule (/play -> ch-play-only) overrides music category rule (ch-music)
  const rules = await getChannelRules(client, guild.id);
  const playCmd = client.commands.get('play');
  const queueCmd = client.commands.get('queue');
  const lfgCmd = client.commands.get('lfg');
  const regularMember = { id: 'user-1', permissions: perms(), roles: { cache: new Collection() } };

  const playInMusicChan = evaluateChannelRule({
    interaction: { commandName: 'play', user: { id: 'user-1' }, member: regularMember, channelId: 'ch-music', channel: channels.get('ch-music'), guild },
    command: playCmd,
    rules,
  });
  assert.equal(playInMusicChan.allowed, false);
  assert.equal(playInMusicChan.scope, 'command');
  assert.match(playInMusicChan.message, /<#ch-play-only>/);

  const playInPlayChan = evaluateChannelRule({
    interaction: { commandName: 'play', user: { id: 'user-1' }, member: regularMember, channelId: 'ch-play-only', channel: channels.get('ch-play-only'), guild },
    command: playCmd,
    rules,
  });
  assert.equal(playInPlayChan.allowed, true);

  // Category rule applies to other Music commands (/queue -> ch-music)
  const queueInGeneral = evaluateChannelRule({
    interaction: { commandName: 'queue', user: { id: 'user-1' }, member: regularMember, channelId: 'ch-general', channel: channels.get('ch-general'), guild },
    command: queueCmd,
    rules,
  });
  assert.equal(queueInGeneral.allowed, false);
  assert.equal(queueInGeneral.scope, 'category');
  assert.match(queueInGeneral.message, /<#ch-music>/);

  // allowMusicInVoiceChats (default true) allows Music commands inside voice-based text chats
  const queueInVc = evaluateChannelRule({
    interaction: { commandName: 'queue', user: { id: 'user-1' }, member: regularMember, channelId: 'ch-vc', channel: channels.get('ch-vc'), guild },
    command: queueCmd,
    rules,
  });
  assert.equal(queueInVc.allowed, true);
  assert.equal(queueInVc.reason, 'voice_music_allowed');

  // Disabling voice-music blocks Music commands in voice-based text chats
  await runRuleCmd('voice-music', { enabled: false });
  const rulesVoiceOff = await getChannelRules(client, guild.id);
  const queueInVcBlocked = evaluateChannelRule({
    interaction: { commandName: 'queue', user: { id: 'user-1' }, member: regularMember, channelId: 'ch-vc', channel: channels.get('ch-vc'), guild },
    command: queueCmd,
    rules: rulesVoiceOff,
  });
  assert.equal(queueInVcBlocked.allowed, false);
  await runRuleCmd('voice-music', { enabled: true });

  // Admin, ManageGuild, Owner, and bypassRoles always bypass
  for (const bit of [P.Administrator, P.ManageGuild]) {
    const res = evaluateChannelRule({
      interaction: { commandName: 'lfg', user: { id: 'staff-1' }, member: { id: 'staff-1', permissions: perms(bit), roles: { cache: new Collection() } }, channelId: 'ch-general', channel: channels.get('ch-general'), guild },
      command: lfgCmd,
      rules,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.reason, 'admin_bypass');
  }

  process.env.OWNER_IDS = 'bot-owner';
  t.after(() => { delete process.env.OWNER_IDS; });
  const ownerRes = evaluateChannelRule({
    interaction: { commandName: 'lfg', user: { id: 'bot-owner' }, member: regularMember, channelId: 'ch-general', channel: channels.get('ch-general'), guild },
    command: lfgCmd,
    rules,
  });
  assert.equal(ownerRes.allowed, true);
  assert.equal(ownerRes.reason, 'admin_bypass');

  const roleBypassRules = { ...rules, bypassRoles: ['role-vip'] };
  const vipMember = { id: 'vip-1', permissions: perms(), roles: { cache: new Collection([['role-vip', { id: 'role-vip' }]]) } };
  const vipRes = evaluateChannelRule({
    interaction: { commandName: 'lfg', user: { id: 'vip-1' }, member: vipMember, channelId: 'ch-general', channel: channels.get('ch-general'), guild },
    command: lfgCmd,
    rules: roleBypassRules,
  });
  assert.equal(vipRes.allowed, true);
  assert.equal(vipRes.reason, 'role_bypass');

  // Deleted channel configured in rule never crashes or leaks broken ID
  await db.set(getChannelRulesKey(guild.id), {
    commands: { lfg: ['ch-deleted-999'] },
    categories: {},
    allowMusicInVoiceChats: true,
    bypassRoles: [],
  });
  const deletedRules = await getChannelRules(client, guild.id);
  const deletedCheck = evaluateChannelRule({
    interaction: { commandName: 'lfg', user: { id: 'user-1' }, member: regularMember, channelId: 'ch-general', channel: channels.get('ch-general'), guild },
    command: lfgCmd,
    rules: deletedRules,
  });
  assert.equal(deletedCheck.allowed, false);
  assert.doesNotMatch(deletedCheck.message, /ch-deleted-999/);
  assert.match(deletedCheck.message, /no longer available/);

  // End-to-end through interactionCreate.js: non-Music violation replies ephemerally with clickable <#channelId>
  await addCommandChannelRule(client, guild.id, 'lfg', 'ch-valo');
  const calls = [];
  const slashInteraction = {
    client,
    guild,
    guildId: guild.id,
    channelId: 'ch-general',
    channel: channels.get('ch-general'),
    id: 'int-lfg-1',
    commandName: 'lfg',
    createdTimestamp: Date.now(),
    user: { id: 'user-1', tag: 'Player#0001' },
    member: regularMember,
    memberPermissions: perms(),
    options: { data: [], getString: () => null, getInteger: () => 2 },
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    async reply(p) { calls.push(['reply', p]); this.replied = true; return p; },
    async deferReply(p) { calls.push(['deferReply', p]); this.deferred = true; },
    async editReply(p) { calls.push(['editReply', p]); return p; },
  };
  await interactionCreate.execute(slashInteraction, client);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'reply');
  assert.equal(calls[0][1].flags, MessageFlags.Ephemeral);
  assert.match(calls[0][1].content, /<#ch-valo>/);

  // Clear single channel, clear command/category, and reset
  await runRuleCmd('clear-command', { command: 'lfg', channel: channels.get('ch-valo') });
  await runRuleCmd('clear-command', { command: 'lfg' });
  await runRuleCmd('clear-category', { category: 'music' });
  await runRuleCmd('reset');
  const afterReset = await getChannelRules(client, guild.id);
  assert.deepEqual(afterReset, { commands: {}, categories: {}, allowMusicInVoiceChats: true, bypassRoles: [] });
});

test('v4.2.0 | /lfg infers mode from channel name and renders clean Other Games cards', async () => {
  // Channel-name default mode inference
  assert.equal(inferLfgMode('lfg-ranked'), 'Competitive');
  assert.equal(inferLfgMode('LFG-COMP-APAC'), 'Competitive');
  assert.equal(inferLfgMode('lfg-unrated'), 'Unrated');
  assert.equal(inferLfgMode('lfg-swiftplay'), 'Swiftplay');
  assert.equal(inferLfgMode('lfg-custom'), 'Custom/Scrim');
  assert.equal(inferLfgMode('scrim-finder'), 'Custom/Scrim');
  assert.equal(inferLfgMode('lfg-other-games'), 'Other Games');
  assert.equal(inferLfgMode('general-chat'), 'Competitive');
  assert.equal(inferLfgMode(undefined), 'Competitive');

  // Slash command definition: mode is optional and includes Other Games; required options come first
  const json = lfgCommand.data.toJSON();
  const modeOpt = json.options.find((o) => o.name === 'mode');
  assert.equal(Boolean(modeOpt.required), false);
  assert.ok(modeOpt.choices.some((c) => c.value === 'Other Games'));
  const firstOptionalIdx = json.options.findIndex((o) => !o.required);
  const lastRequiredIdx = json.options.reduce((acc, o, idx) => (o.required ? idx : acc), -1);
  assert.ok(lastRequiredIdx < firstOptionalIdx, 'Required slash options must precede optional options');

  const runLfg = async (channelName, args = {}) => {
    const client = {};
    let replyPayload;
    await lfgCommand.execute({
      client,
      id: 'party-' + channelName,
      guildId: 'g1',
      channelId: 'c1',
      channel: { id: 'c1', name: channelName },
      user: { id: 'leader-1' },
      options: {
        getInteger: () => args.slots ?? 2,
        getString: (k) => args[k] ?? null,
      },
      reply: async (p) => {
        replyPayload = p;
        return { resource: { message: { id: 'msg-1' } } };
      },
    });
    return { payload: replyPayload, party: client.lfgParties.get('party-' + channelName) };
  };

  for (const [channelName, expectedMode] of [
    ['lfg-ranked', 'Competitive'],
    ['lfg-unrated', 'Unrated'],
    ['lfg-custom', 'Custom/Scrim'],
    ['lfg-other-games', 'Other Games'],
  ]) {
    const { payload, party } = await runLfg(channelName, { note: 'Chill squad' });
    assert.equal(party.mode, expectedMode);
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    validateV2Components(payload.components);
  }

  // Other Games hides VALORANT rank range when min_rank/max_rank omitted
  const otherDefault = await runLfg('lfg-other-games', { note: 'Minecraft survival realm' });
  const otherText = extractV2Text(otherDefault.payload);
  assert.match(otherText, /### Other Games/);
  assert.doesNotMatch(otherText, /\*\*Rank:\*\*/);
  assert.match(otherText, /Minecraft survival realm/);

  // Other Games still shows rank range if explicitly provided
  const otherExplicitRank = await runLfg('lfg-other-games', { min_rank: 'Gold', max_rank: 'Diamond' });
  assert.match(extractV2Text(otherExplicitRank.payload), /\*\*Rank:\*\* Gold – Diamond/);
});

test('v4.2.0 | Rank Hub V2 panel, modal limits, one-step link+sync, hub buttons, and verifyFlow Link Riot ID button', async () => {
  // 1. Rank Hub V2 panel serialization & limits
  const hubPayload = buildRankHubPayload();
  assert.equal(hubPayload.flags, MessageFlags.IsComponentsV2);
  validateV2Components(hubPayload.components);
  assert.ok(countV2Components(hubPayload.components) <= V2_LIMITS.MAX_COMPONENTS);
  assert.ok(countV2TextChars(hubPayload.components) <= V2_LIMITS.MAX_TEXT_DISPLAY_CHARS);
  const hubButtons = extractV2InteractiveComponents(hubPayload);
  assert.deepEqual(
    hubButtons.map((b) => b.custom_id),
    [RANKLINK_BUTTON_IDS.OPEN_MODAL, RANKLINK_BUTTON_IDS.SYNC_NOW, RANKLINK_BUTTON_IDS.MY_STATS],
  );
  assert.deepEqual(
    hubButtons.map((b) => b.label),
    ['Link / Update Riot ID', 'Sync Rank Now', 'My Stats'],
  );
  for (const btn of hubButtons) {
    assert.ok(btn.label.length <= 45);
    assert.ok(btn.custom_id.length <= 100);
  }

  // 2. Modal definition & label <= 45 chars
  const modal = buildRankLinkModal().toJSON();
  assert.equal(modal.custom_id, RANKLINK_MODAL_ID);
  assert.ok(modal.title.length <= 45);
  assert.equal(modal.components.length, 2);
  for (const row of modal.components) {
    const input = row.components[0];
    assert.ok(input.label.length <= 45, `Modal label exceeds 45 chars: ${input.label}`);
    assert.ok(input.custom_id.length <= 100);
  }

  // 3. End-to-end routing via interactionCreate: open_modal -> modal submit (one-step link+sync) -> sync_now -> my_stats
  const db = new MemoryStorage();
  const me = { id: 'bot', permissions: perms(P.ManageRoles), roles: { highest: { position: 10 } } };
  const diamondRole = { id: 'role-diamond', name: 'Diamond', position: 4, managed: false, permissions: perms() };
  const goldRole = { id: 'role-gold', name: 'Gold', position: 3, managed: false, permissions: perms() };
  const verifiedRole = { id: 'role-verified', name: 'Verified', position: 1, managed: false, permissions: perms() };
  const ageRole = { id: 'role-age', name: '18-23', position: 2, managed: false, permissions: perms() };
  const genderRole = { id: 'role-gender', name: 'Male', position: 2, managed: false, permissions: perms() };

  const memberRoles = new Collection([[goldRole.id, goldRole]]);
  const guild = {
    id: 'guild-hub',
    name: 'BANORANT PH',
    members: {
      me,
      fetch: async () => ({ id: 'user-hub', roles: { cache: memberRoles } }),
    },
    roles: {
      cache: new Collection([
        [diamondRole.id, diamondRole],
        [goldRole.id, goldRole],
        [verifiedRole.id, verifiedRole],
        [ageRole.id, ageRole],
        [genderRole.id, genderRole],
      ]),
    },
    channels: { cache: new Collection() },
  };
  const member = {
    id: 'user-hub',
    guild,
    user: { id: 'user-hub', tag: 'Yuri#0001' },
    permissions: perms(),
    roles: {
      cache: memberRoles,
      add: mock.fn(async (role) => {
        const r = typeof role === 'string' ? guild.roles.cache.get(role) : role;
        if (r) memberRoles.set(r.id, r);
      }),
      remove: mock.fn(async (roles) => {
        const list = typeof roles === 'string' ? [roles] : [...(roles.values?.() ?? [roles])];
        for (const r of list) memberRoles.delete(r?.id ?? r);
      }),
    },
  };

  const client = {
    db,
    buttons: new Map(),
    selectMenus: new Map(),
    modals: new Map(),
    cooldowns: new Map(),
    guilds: { cache: new Collection([[guild.id, guild]]) },
    valorantApi: createValorantApi({
      key: 'test-key',
      fetchImpl: async (url) => {
        const str = String(url);
        if (str.includes('/account/')) {
          return Response.json({ data: { name: 'Yuri', tag: 'PH', puuid: 'puuid-hub', account_level: 105 } });
        }
        if (str.includes('/stored-matches/')) {
          return Response.json({
            data: [{
              meta: { map: { name: 'Ascent' } },
              stats: { team: 'Red', character: { name: 'Jett' }, kills: 20, deaths: 10, assists: 4 },
              teams: { red: 13, blue: 7 },
            }],
          });
        }
        return Response.json({
          data: {
            puuid: 'puuid-hub',
            current: { tier: { name: 'Diamond 2' }, rr: 68 },
            peak: { tier: { name: 'Ascendant 1' } },
          },
        });
      },
    }),
  };
  await loadCommands(client);
  await loadInteractions(client);
  assert.ok(client.buttons.has('ranklink'));
  assert.ok(client.modals.has('ranklink'));

  // /ranklink panel denies regular members and posts Rank Hub for ManageGuild
  const sentPanels = [];
  const targetChannel = {
    id: 'ch-hub',
    permissionsFor: () => perms(P.ViewChannel, P.SendMessages),
    send: async (p) => { sentPanels.push(p); return { id: 'msg-hub' }; },
  };
  const makeRanklinkSlash = (sub, args = {}, userPerms = perms()) => ({
    client,
    guild,
    guildId: guild.id,
    channel: targetChannel,
    user: { id: 'caller' },
    member: { id: 'caller', permissions: userPerms, roles: { cache: new Collection() } },
    memberPermissions: userPerms,
    options: {
      getSubcommand: () => sub,
      getChannel: (k) => args[k] ?? null,
      getBoolean: (k) => args[k] ?? null,
      getString: (k) => args[k] ?? null,
    },
    async deferReply(p) { this.deferred = true; this.deferFlags = p?.flags; },
    async editReply(p) { return p; },
  });

  assert.match((await ranklinkCommand.execute(makeRanklinkSlash('panel'))).content, /Manage Server/);
  assert.equal(sentPanels.length, 0);
  const postedRes = await ranklinkCommand.execute(makeRanklinkSlash('panel', { channel: targetChannel }, perms(P.ManageGuild)));
  assert.match(postedRes.content, /<#ch-hub>/);
  assert.equal(sentPanels.length, 1);
  validateV2Components(sentPanels[0].components);

  // /ranklink autosync toggles guild auto-sync setting
  assert.equal(await getGuildAutoSyncEnabled(client, guild.id), true);
  await ranklinkCommand.execute(makeRanklinkSlash('autosync', { enabled: false }, perms(P.ManageGuild)));
  assert.equal(await getGuildAutoSyncEnabled(client, guild.id), false);
  await ranklinkCommand.execute(makeRanklinkSlash('autosync', { enabled: true }, perms(P.ManageGuild)));
  assert.equal(await getGuildAutoSyncEnabled(client, guild.id), true);

  // Button: ranklink:open_modal shows modal
  let shownModal = null;
  await interactionCreate.execute({
    client,
    guild,
    guildId: guild.id,
    customId: RANKLINK_BUTTON_IDS.OPEN_MODAL,
    user: member.user,
    member,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    showModal: async (m) => { shownModal = m; },
  }, client);
  assert.equal(shownModal.toJSON().custom_id, RANKLINK_MODAL_ID);

  // Modal submit: ranklink:modal saves link AND immediately syncs Diamond role (removing Gold)
  const modalEdits = [];
  let modalDeferFlags = null;
  await interactionCreate.execute({
    client,
    guild,
    guildId: guild.id,
    customId: RANKLINK_MODAL_ID,
    user: member.user,
    member,
    fields: {
      getTextInputValue: (id) => (id === 'riot_id' ? 'Yuri#PH' : ''),
    },
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => true,
    async deferReply(p) { this.deferred = true; modalDeferFlags = p?.flags; },
    async editReply(p) { modalEdits.push(p); return p; },
  }, client);
  assert.equal(modalDeferFlags, MessageFlags.Ephemeral);
  assert.match(modalEdits[0].content, /Linked & synced \*\*Yuri#PH\*\* · \*\*Diamond 2\*\*/);
  assert.ok(memberRoles.has(diamondRole.id));
  assert.ok(!memberRoles.has(goldRole.id));
  const savedLink = await db.get(getRankLinkKey(guild.id, member.id));
  assert.equal(savedLink.puuid, 'puuid-hub');
  assert.equal(savedLink.region, 'ap');
  assert.equal(savedLink.lastRank, 'Diamond 2');

  // Button: ranklink:sync_now respects 15m cooldown right after modal sync
  const syncEdits = [];
  await interactionCreate.execute({
    client,
    guild,
    guildId: guild.id,
    customId: RANKLINK_BUTTON_IDS.SYNC_NOW,
    user: member.user,
    member,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    async deferReply(p) { this.deferred = true; this.deferFlags = p?.flags; },
    async editReply(p) { syncEdits.push(p); return p; },
  }, client);
  assert.match(syncEdits[0].content, /cooldown/i);

  // Button: ranklink:my_stats renders ephemeral Components V2 valostats card
  const statsEdits = [];
  let statsDeferFlags = null;
  await interactionCreate.execute({
    client,
    guild,
    guildId: guild.id,
    customId: RANKLINK_BUTTON_IDS.MY_STATS,
    user: member.user,
    member,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    async deferReply(p) { this.deferred = true; statsDeferFlags = p?.flags; },
    async editReply(p) { statsEdits.push(p); return p; },
  }, client);
  assert.equal(statsDeferFlags, MessageFlags.Ephemeral);
  assert.equal(statsEdits[0].flags, MessageFlags.IsComponentsV2);
  validateV2Components(statsEdits[0].components);
  assert.match(extractV2Text(statsEdits[0]), /Diamond 2.*68 RR.*Ascent.*Jett/s);

  // 4. verifyFlow completion includes Link Riot ID (ranklink:open_modal) button
  memberRoles.clear();
  const verifyConfirm = verifyButtons.find((b) => b.name === 'verify_confirm');
  const verifyEditCalls = [];
  const verifyInteraction = {
    client,
    guild,
    guildId: guild.id,
    user: member.user,
    member,
    async deferUpdate() { this.deferred = true; },
    async editReply(p) { verifyEditCalls.push(p); return p; },
    async followUp(p) { return p; },
  };
  setPending(verifyInteraction, { age: '18-23', gender: 'Male', rank: 'Gold' });
  await verifyConfirm.execute(verifyInteraction);
  assert.equal(verifyEditCalls.length, 1);
  const completionButtons = verifyEditCalls[0].components[0].toJSON().components;
  assert.equal(completionButtons.length, 1);
  assert.equal(completionButtons[0].custom_id, RANKLINK_BUTTON_IDS.OPEN_MODAL);
  assert.equal(completionButtons[0].label, 'Link Riot ID');
  assert.ok(completionButtons[0].label.length <= 45);
});

test('v4.2.0 | background rank auto-sync enforces batch cap (4/tick), 6h freshness, 429 abort, overlap guard, unset API key no-op, and 10007 cleanup', async (t) => {
  const now = 100_000_000_000;

  // 1. Unset HENRIK_API_KEY is a clean no-op
  delete process.env.HENRIK_API_KEY;
  const noKeyDb = new MemoryStorage();
  const listSpy = t.mock.method(noKeyDb, 'list');
  const noKeyResult = await runRankAutoSync({ db: noKeyDb, guilds: { cache: new Collection() } }, { now });
  assert.equal(noKeyResult.skipped, true);
  assert.equal(noKeyResult.reason, 'unconfigured');
  assert.equal(listSpy.mock.callCount(), 0);

  // 2. Batch cap of 4/tick, 6h freshness window, role update, and 10007 cleanup
  const db = new MemoryStorage();
  const me = { id: 'bot', permissions: perms(P.ManageRoles), roles: { highest: { position: 10 } } };
  const goldRole = { id: 'r-gold', name: 'Gold', position: 2, managed: false, permissions: perms() };
  const platRole = { id: 'r-plat', name: 'Platinum', position: 3, managed: false, permissions: perms() };

  const makeMember = (id, initialRole = goldRole) => {
    const roles = new Collection([[initialRole.id, initialRole]]);
    return {
      id,
      roles: {
        cache: roles,
        add: mock.fn(async (rid) => {
          const role = rid === platRole.id ? platRole : goldRole;
          roles.set(role.id, role);
        }),
        remove: mock.fn(async (rid) => { roles.delete(rid); }),
      },
    };
  };

  const activeMembers = new Map();
  for (let idx = 1; idx <= 6; idx++) {
    activeMembers.set(`u${idx}`, makeMember(`u${idx}`, goldRole));
  }
  activeMembers.set('fresh-user', makeMember('fresh-user', goldRole));

  const guild = {
    id: 'g-auto',
    roles: { cache: new Collection([[goldRole.id, goldRole], [platRole.id, platRole]]) },
    members: {
      me,
      cache: new Collection(),
      fetch: async (id) => {
        if (id === 'departed-user') {
          throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        }
        if (id === 'transient-err-user') {
          throw Object.assign(new Error('Temporary outage'), { code: 50001 });
        }
        return activeMembers.get(id);
      },
    },
  };

  // Seed: 1 fresh user (<6h), 1 departed user (10007), 1 transient error user, and 6 stale users (>6h)
  await db.set(getRankLinkKey(guild.id, 'fresh-user'), {
    name: 'Fresh', tag: 'PH', region: 'ap', platform: 'pc', puuid: 'p-fresh',
    lastRank: 'Gold 1', lastAutoSyncedAt: now - (RANK_AUTOSYNC_STALE_MS - 60_000),
  });
  await db.set(getRankLinkKey(guild.id, 'departed-user'), {
    name: 'Left', tag: 'PH', region: 'ap', platform: 'pc', puuid: 'p-left',
    lastRank: 'Gold 1', lastAutoSyncedAt: 0,
  });
  await db.set(getRankLinkKey(guild.id, 'transient-err-user'), {
    name: 'Temp', tag: 'PH', region: 'ap', platform: 'pc', puuid: 'p-temp',
    lastRank: 'Gold 1', lastAutoSyncedAt: 1,
  });
  for (let idx = 1; idx <= 6; idx++) {
    await db.set(getRankLinkKey(guild.id, `u${idx}`), {
      name: `Player${idx}`, tag: 'PH', region: 'ap', platform: 'pc', puuid: `p-${idx}`,
      lastRank: 'Gold 2', lastAutoSyncedAt: now - RANK_AUTOSYNC_STALE_MS - (10 - idx) * 1000,
    });
  }

  const fetchedNames = [];
  const client = {
    db,
    guilds: { cache: new Collection([[guild.id, guild]]) },
    valorantApi: createValorantApi({
      key: 'test-key',
      fetchImpl: async (url) => {
        const name = decodeURIComponent(String(url).split('/').at(-2));
        fetchedNames.push(name);
        return Response.json({
          data: { current: { tier: { name: 'Platinum 1' }, rr: 25 } },
        });
      },
    }),
  };

  const tick1 = await runRankAutoSync(client, { now });
  assert.equal(tick1.skipped, false);
  assert.equal(tick1.processed, RANK_AUTOSYNC_BATCH_LIMIT);
  assert.equal(tick1.updated, RANK_AUTOSYNC_BATCH_LIMIT);
  assert.equal(tick1.cleaned, 1);
  assert.equal(tick1.rateLimited, false);
  assert.equal(fetchedNames.length, 4);
  assert.ok(!fetchedNames.includes('Fresh'), 'Fresh member (<6h) must be skipped');

  // Stale departed link (10007) cleaned; transient error link preserved
  assert.equal(await db.get(getRankLinkKey(guild.id, 'departed-user')), null);
  assert.ok(await db.get(getRankLinkKey(guild.id, 'transient-err-user')));

  // Synced members received Platinum role and updated lastAutoSyncedAt
  assert.ok(activeMembers.get('u1').roles.cache.has(platRole.id));
  assert.ok(!activeMembers.get('u1').roles.cache.has(goldRole.id));
  assert.equal((await db.get(getRankLinkKey(guild.id, 'u1'))).lastAutoSyncedAt, now);

  // 3. 429 early abort stops immediately for the tick without marking rate-limited user as synced
  const rlDb = new MemoryStorage();
  for (let idx = 1; idx <= 3; idx++) {
    await rlDb.set(getRankLinkKey(guild.id, `u${idx}`), {
      name: `RL${idx}`, tag: 'PH', region: 'ap', platform: 'pc', puuid: `p-${idx}`,
      lastRank: 'Gold 1', lastAutoSyncedAt: idx,
    });
  }
  let rlCalls = 0;
  const rlClient = {
    db: rlDb,
    guilds: { cache: new Collection([[guild.id, guild]]) },
    valorantApi: createValorantApi({
      key: 'test-key',
      fetchImpl: async () => {
        rlCalls += 1;
        if (rlCalls === 2) {
          return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
        }
        return Response.json({ data: { current: { tier: { name: 'Platinum 1' }, rr: 10 } } });
      },
    }),
  };
  const rlResult = await runRankAutoSync(rlClient, { now });
  assert.equal(rlResult.rateLimited, true);
  assert.equal(rlResult.processed, 1);
  assert.equal(rlCalls, 2);
  assert.equal((await rlDb.get(getRankLinkKey(guild.id, 'u2'))).lastAutoSyncedAt, 2);

  // 4. Overlap guard prevents concurrent ticks from stacking
  let releaseFetch;
  const slowClient = {
    db: rlDb,
    guilds: { cache: new Collection([[guild.id, guild]]) },
    valorantApi: {
      configured: true,
      region: 'ap',
      mmr: () => new Promise((resolve) => {
        releaseFetch = () => resolve({ current: { tier: { name: 'Platinum 1' }, rr: 10 } });
      }),
    },
  };
  const firstRun = runRankAutoSync(slowClient, { now: now + RANK_AUTOSYNC_STALE_MS + 1000 });
  await new Promise((r) => setImmediate(r));
  const overlapped = await runRankAutoSync(slowClient, { now: now + RANK_AUTOSYNC_STALE_MS + 1000 });
  assert.equal(overlapped.skipped, true);
  assert.equal(overlapped.reason, 'overlap');
  releaseFetch();
  // Drain remaining slow calls for the tick
  while (true) {
    const done = await Promise.race([firstRun.then(() => true), new Promise((r) => setImmediate(() => r(false)))]);
    if (done) break;
    releaseFetch?.();
  }
  await firstRun;

  // 5. YurisChamber.setupCronJobs registers rank_auto_sync every 15 minutes with noOverlap: true
  //    and shutdown() stops every scheduled cron task cleanly.
  const scheduled = [];
  let stoppedCount = 0;
  t.mock.method(cron, 'schedule', (expr, fn, opts) => {
    const task = { expr, opts, stop: () => { stoppedCount += 1; } };
    scheduled.push(task);
    return task;
  });
  const bot = new YurisChamber({ exit: () => {} });
  bot.destroy = async () => {};
  bot.db = { close: async () => {} };
  bot.setupCronJobs();
  assert.ok(
    scheduled.some((entry) => entry.expr === '*/15 * * * *' && entry.opts?.noOverlap === true),
    'Expected */15 * * * * cron job with noOverlap: true',
  );
  // Count how many 15-min cron jobs exist (birthday_check + rank_auto_sync = 2)
  assert.equal(scheduled.filter((entry) => entry.expr === '*/15 * * * *').length, 2);
  await bot.shutdown('TEST');
  assert.equal(stoppedCount, scheduled.length, 'Every scheduled cron job must stop during shutdown');
});

test('v4.2.0 | regressions: blocked Music command never defers publicly, partial/thread channels handled safely, autocomplete routes cleanly, and auto-sync caps failed API attempts + respects manual syncs', async () => {
  const db = new MemoryStorage();
  const channels = new Collection([
    ['ch-general', { id: 'ch-general', name: 'general', isVoiceBased: () => false, isThread: () => false }],
    ['ch-music', { id: 'ch-music', name: 'music-requests', isVoiceBased: () => false, isThread: () => false }],
    ['ch-valo', { id: 'ch-valo', name: 'valorant', isVoiceBased: () => false, isThread: () => false }],
    ['ch-vc', { id: 'ch-vc', name: 'Squad VC 1', isVoiceBased: () => true, isThread: () => false }],
  ]);
  const guild = {
    id: 'guild-reg',
    name: 'BANORANT PH',
    ownerId: 'guild-owner',
    channels: { cache: channels },
    members: { me: { id: 'bot', permissions: perms(P.Administrator) } },
  };
  const client = {
    db,
    cooldowns: new Map(),
    buttons: new Map(),
    selectMenus: new Map(),
    modals: new Map(),
    guilds: { cache: new Collection([[guild.id, guild]]) },
    music: { configured: true, useable: true, getPlayer: () => null },
  };
  await loadCommands(client);

  await addCategoryChannelRule(client, guild.id, 'music', 'ch-music');
  await addCategoryChannelRule(client, guild.id, 'valorant', 'ch-valo');

  const regularMember = { id: 'user-reg', permissions: perms(), roles: { cache: new Collection() } };

  // 1. Blocked public-deferred Music command (/play) must reply ephemerally BEFORE any deferReply()
  const playCalls = [];
  const blockedPlay = {
    client,
    guild,
    guildId: guild.id,
    channelId: 'ch-general',
    channel: channels.get('ch-general'),
    id: 'int-play-blocked',
    commandName: 'play',
    createdTimestamp: Date.now(),
    user: { id: 'user-reg', tag: 'Player#0001' },
    member: regularMember,
    memberPermissions: perms(),
    options: { data: [], getString: () => 'lofi beats', getSubcommand: () => null },
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    async deferReply(p) { playCalls.push(['deferReply', p]); this.deferred = true; },
    async reply(p) { playCalls.push(['reply', p]); this.replied = true; return p; },
    async editReply(p) { playCalls.push(['editReply', p]); return p; },
    async deleteReply() { playCalls.push(['deleteReply']); },
    async followUp(p) { playCalls.push(['followUp', p]); return p; },
  };
  await interactionCreate.execute(blockedPlay, client);
  assert.equal(playCalls.length, 1);
  assert.equal(playCalls[0][0], 'reply', 'Must reply directly without any public deferReply()');
  assert.equal(playCalls[0][1].flags, MessageFlags.Ephemeral);
  assert.match(playCalls[0][1].content, /<#ch-music>/);

  // 2. /channelrules autocomplete routes cleanly through interactionCreate within 2.4s timeout
  const responded = [];
  const autoInteraction = {
    client,
    guild,
    guildId: guild.id,
    id: 'int-auto-cr',
    commandName: 'channelrules',
    memberPermissions: perms(P.Administrator),
    createdTimestamp: Date.now(),
    user: { id: 'admin-1', tag: 'Admin#0001' },
    options: { getFocused: () => 'rank' },
    isAutocomplete: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    async respond(list) { responded.push(list); this.responded = true; },
  };
  await interactionCreate.execute(autoInteraction, client);
  assert.equal(responded.length, 1);
  assert.ok(responded[0].some((choice) => choice.value === 'ranklink'));
  assert.ok(responded[0].length <= 25);

  // 3. Partial voice channels, unknown partials, and threads never crash allowMusicInVoiceChats or parent resolution
  const rules = await getChannelRules(client, guild.id);
  const playCmd = client.commands.get('play');
  const lfgCmd = client.commands.get('lfg');

  // Partial voice channel resolved via guild.channels.cache
  const cachedPartialVc = evaluateChannelRule({
    interaction: {
      commandName: 'play',
      user: { id: 'user-reg' },
      member: regularMember,
      channelId: 'ch-vc',
      channel: { id: 'ch-vc', partial: true },
      guild,
    },
    command: playCmd,
    rules,
  });
  assert.equal(cachedPartialVc.allowed, true);
  assert.equal(cachedPartialVc.reason, 'voice_music_allowed');

  // Uncached partial voice channel with only ChannelType.GuildVoice (no isVoiceBased helper)
  const rawPartialVc = evaluateChannelRule({
    interaction: {
      commandName: 'play',
      user: { id: 'user-reg' },
      member: regularMember,
      channelId: 'ch-vc-uncached',
      channel: { id: 'ch-vc-uncached', partial: true, type: ChannelType.GuildVoice },
      guild,
    },
    command: playCmd,
    rules,
  });
  assert.equal(rawPartialVc.allowed, true);
  assert.equal(rawPartialVc.reason, 'voice_music_allowed');

  // Uncached unknown partial (no type, no methods) fails closed cleanly without throwing
  const unknownPartial = evaluateChannelRule({
    interaction: {
      commandName: 'play',
      user: { id: 'user-reg' },
      member: regularMember,
      channelId: 'ch-unknown-partial',
      channel: { id: 'ch-unknown-partial', partial: true },
      guild,
    },
    command: playCmd,
    rules,
  });
  assert.equal(unknownPartial.allowed, false);
  assert.match(unknownPartial.message, /<#ch-music>/);

  // Partial thread inside an allowed parent channel inherits parent channel allowance without crashing
  const partialThread = evaluateChannelRule({
    interaction: {
      commandName: 'lfg',
      user: { id: 'user-reg' },
      member: regularMember,
      channelId: 'th-valo-1',
      channel: { id: 'th-valo-1', partial: true, type: ChannelType.PublicThread, parentId: 'ch-valo' },
      guild,
    },
    command: lfgCmd,
    rules,
  });
  assert.equal(partialThread.allowed, true);
  assert.equal(partialThread.reason, 'channel_allowed');

  // 4. runRankAutoSync caps failed (500/404) API attempts at RANK_AUTOSYNC_BATCH_LIMIT (4/tick)
  //    and skips users recently synced via manual /ranklink sync (lastSyncedAt)
  const now = 200_000_000_000;
  const autoDb = new MemoryStorage();
  const me = { id: 'bot', permissions: perms(P.ManageRoles), roles: { highest: { position: 10 } } };
  const goldRole = { id: 'r-gold', name: 'Gold', position: 2, managed: false, permissions: perms() };
  const platRole = { id: 'r-plat', name: 'Platinum', position: 3, managed: false, permissions: perms() };

  const makeAutoMember = (id, failRoleAdd = false) => {
    const roles = new Collection([[goldRole.id, goldRole]]);
    return {
      id,
      roles: {
        cache: roles,
        add: mock.fn(async (rid) => {
          if (failRoleAdd) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
          roles.set(rid, rid === platRole.id ? platRole : goldRole);
        }),
        remove: mock.fn(async (rid) => { roles.delete(rid); }),
      },
    };
  };

  const membersMap = new Map();
  for (let idx = 1; idx <= 8; idx++) {
    membersMap.set(`err-${idx}`, makeAutoMember(`err-${idx}`));
    await autoDb.set(getRankLinkKey('g-cap', `err-${idx}`), {
      name: `Err${idx}`, tag: 'PH', region: 'ap', platform: 'pc', puuid: `p-err-${idx}`,
      lastRank: 'Gold 1', lastAutoSyncedAt: idx,
    });
  }
  membersMap.set('recent-manual', makeAutoMember('recent-manual'));
  await autoDb.set(getRankLinkKey('g-cap', 'recent-manual'), {
    name: 'RecentManual', tag: 'PH', region: 'ap', platform: 'pc', puuid: 'p-recent',
    lastRank: 'Gold 1', lastSyncedAt: now - 60_000,
  });

  const capGuild = {
    id: 'g-cap',
    roles: { cache: new Collection([[goldRole.id, goldRole], [platRole.id, platRole]]) },
    members: { me, cache: new Collection(), fetch: async (id) => membersMap.get(id) },
  };

  let errorCalls = 0;
  const errClient = {
    db: autoDb,
    guilds: { cache: new Collection([[capGuild.id, capGuild]]) },
    valorantApi: createValorantApi({
      key: 'test-key',
      fetchImpl: async () => {
        errorCalls += 1;
        return new Response(null, { status: 503 });
      },
    }),
  };
  const errTick = await runRankAutoSync(errClient, { now });
  assert.equal(errorCalls, RANK_AUTOSYNC_BATCH_LIMIT, 'Failed API attempts must still respect 4/tick cap');
  assert.equal(errTick.processed, 0);

  // 5. Role-edit failure for one member does not abort remaining members in the batch,
  //    and recently manual-synced user is skipped.
  const isoDb = new MemoryStorage();
  const brokenMember = makeAutoMember('broken-1', true);
  const healthyMember = makeAutoMember('healthy-2', false);
  const manualMember = makeAutoMember('manual-3', false);
  const isoMembers = new Map([
    ['broken-1', brokenMember],
    ['healthy-2', healthyMember],
    ['manual-3', manualMember],
  ]);
  await isoDb.set(getRankLinkKey('g-iso', 'broken-1'), {
    name: 'Broken', tag: 'PH', region: 'ap', platform: 'pc', puuid: 'p-b1', lastAutoSyncedAt: 1,
  });
  await isoDb.set(getRankLinkKey('g-iso', 'healthy-2'), {
    name: 'Healthy', tag: 'PH', region: 'ap', platform: 'pc', puuid: 'p-h2', lastAutoSyncedAt: 2,
  });
  await isoDb.set(getRankLinkKey('g-iso', 'manual-3'), {
    name: 'Manual', tag: 'PH', region: 'ap', platform: 'pc', puuid: 'p-m3', lastSyncedAt: now - 10_000,
  });
  const isoGuild = {
    id: 'g-iso',
    roles: { cache: new Collection([[goldRole.id, goldRole], [platRole.id, platRole]]) },
    members: { me, cache: new Collection(), fetch: async (id) => isoMembers.get(id) },
  };
  const isoFetched = [];
  const isoTick = await runRankAutoSync({
    db: isoDb,
    guilds: { cache: new Collection([[isoGuild.id, isoGuild]]) },
    valorantApi: createValorantApi({
      key: 'test-key',
      fetchImpl: async (url) => {
        isoFetched.push(decodeURIComponent(String(url).split('/').at(-2)));
        return Response.json({ data: { current: { tier: { name: 'Platinum 2' }, rr: 50 } } });
      },
    }),
  }, { now });
  assert.deepEqual(isoFetched, ['Broken', 'Healthy']);
  assert.equal(isoTick.updated, 1);
  assert.ok(healthyMember.roles.cache.has(platRole.id));
  assert.equal((await isoDb.get(getRankLinkKey('g-iso', 'broken-1'))).lastAutoSyncedAt, 1);
  assert.equal((await isoDb.get(getRankLinkKey('g-iso', 'healthy-2'))).lastAutoSyncedAt, now);
});
