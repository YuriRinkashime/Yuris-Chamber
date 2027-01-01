import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  ChannelType,
  Collection,
  ComponentType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from 'discord.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import {
  V2_COLORS,
  countV2Components,
  countV2TextChars,
  extractV2InteractiveComponents,
  extractV2Text,
  renderProgressBar,
  safeThumbnailSection,
  validateV2Components,
} from '../src/utils/componentsV2.js';
import { RANKS } from '../src/config/valorant.js';
import { ACTIVITY } from '../src/services/rankRoles.js';
import { getGuildConfig, updateGuildConfig } from '../src/services/config/guildConfig.js';
import { getJoinToCreateConfigKey, getRankRolesKey, getUserLevelKey } from '../src/utils/database/keys.js';
import { saveWelcomeConfig } from '../src/utils/database.js';
import { checkServer } from '../src/services/serverAudit.js';
import { loadCommands } from '../src/handlers/loaders/commandLoader.js';
import { createInitialHelpMenu } from '../src/commands/Core/help.js';
import { createAllCommandsMenu } from '../src/handlers/help/helpSelectMenus.js';
import { addXp } from '../src/services/leveling/xpSystem.js';
import { getLevelingConfig } from '../src/services/leveling/leveling.js';
import { reconcileLevelRoles } from '../src/services/leveling/levelRoleSyncService.js';
import * as polls from '../src/services/pollService.js';
import {
  buildGiveawayCardPayload,
  endSimpleGiveaway,
} from '../src/services/giveawayService.js';
import guildMemberAdd from '../src/events/guildMemberAdd.js';
import guildMemberRemove from '../src/events/guildMemberRemove.js';
import gwEnter from '../src/interactions/buttons/giveaway/gw_enter.js';
import giveawayModal from '../src/interactions/modals/giveaway_modal.js';
import pollModal from '../src/interactions/modals/poll_modal.js';
import pollVote from '../src/interactions/buttons/poll/poll_vote.js';
import { createValorantApi } from '../src/services/valorantApi.js';

Object.assign(process.env, { LOG_TO_FILE: '0', LOG_LEVEL: 'error', NODE_ENV: 'test' });

const registry = { buttons: new Map(), selectMenus: new Map(), modals: new Map() };
const commands = await loadCommands(registry);
const perms = (...bits) => new PermissionsBitField(bits);

function assertStrictV2(payload, { ephemeral = false, allowFiles = false } = {}) {
  const expectedFlags = MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0);
  assert.equal(payload.flags, expectedFlags, `Expected flags ${expectedFlags}, got ${payload.flags}`);
  assert.equal('content' in payload, false, 'V2 payload must not include legacy content');
  assert.equal('embeds' in payload, false, 'V2 payload must not include legacy embeds');
  if (!allowFiles) assert.equal(payload.files, undefined);
  assert.ok(Array.isArray(payload.components) && payload.components.length >= 1);

  const serialized = payload.components.map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
  validateV2Components(serialized);
  assert.ok(countV2Components(serialized) <= 40, 'Components count must be <= 40');
  assert.ok(countV2TextChars(serialized) <= 4000, 'TextDisplay chars must be <= 4000');

  return {
    serialized,
    text: extractV2Text(serialized),
    controls: extractV2InteractiveComponents(serialized),
  };
}

function makeInteraction(client, overrides = {}) {
  return {
    client,
    id: 'int-5b',
    guildId: 'guild-5b',
    channelId: 'chan-main',
    user: {
      id: 'user-1',
      tag: 'Yuri#0001',
      username: 'Yuri',
      displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/abc.png',
    },
    member: {
      id: 'user-1',
      displayName: 'Yuri',
      displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/abc.png',
      roles: { cache: new Collection() },
    },
    memberPermissions: perms(),
    deferred: false,
    replied: false,
    async deferReply(options) {
      this.deferred = true;
      this.deferFlags = options?.flags;
    },
    async deferUpdate() {
      this.deferred = true;
    },
    async reply(payload) {
      this.replied = true;
      this.response = payload;
      return payload;
    },
    async editReply(payload) {
      this.response = payload;
      return payload;
    },
    async followUp(payload) {
      this.followUpPayload = payload;
      return payload;
    },
    ...overrides,
  };
}

test('5B | design system palette, progress bars, and safe HTTPS thumbnail sections', () => {
  assert.equal(V2_COLORS.valorant, 0xff4655);
  assert.equal(typeof V2_COLORS.music, 'number');
  assert.equal(typeof V2_COLORS.success, 'number');
  assert.equal(typeof V2_COLORS.warning, 'number');
  assert.equal(typeof V2_COLORS.giveaway, 'number');
  assert.equal(V2_COLORS.error, V2_COLORS.danger);

  assert.equal(renderProgressBar(0, 100, 10), '▱'.repeat(10));
  assert.equal(renderProgressBar(50, 100, 10), '▰'.repeat(5) + '▱'.repeat(5));
  assert.equal(renderProgressBar(150, 100, 10), '▰'.repeat(10));
  assert.equal(renderProgressBar(-5, 100, 10), '▱'.repeat(10));
  assert.equal(renderProgressBar(10, 0, 8), '▱'.repeat(8));

  const withThumb = safeThumbnailSection(['### Header'], 'https://cdn.discordapp.com/a.png', 'Avatar');
  assert.equal(withThumb.toJSON().type, ComponentType.Section);
  assert.equal(withThumb.toJSON().accessory.type, ComponentType.Thumbnail);

  const fallback = safeThumbnailSection(['### Header'], 'http://insecure.example/a.png');
  assert.ok(Array.isArray(fallback));
  assert.equal(fallback[0].toJSON().type, ComponentType.TextDisplay);
  const fallbackNull = safeThumbnailSection(['### Header'], null);
  assert.ok(Array.isArray(fallbackNull));
  assert.equal(fallbackNull[0].toJSON().type, ComponentType.TextDisplay);
});

test('5B | /logging, /levelrewards, and /birthday role persist, enforce admin & hierarchy guards, and drive serverAudit to 100% PASS', async () => {
  const db = new MemoryStorage();
  const client = { db, commands };

  const botPermAll = perms(
    P.ManageRoles, P.ManageChannels, P.ModerateMembers, P.Connect, P.Speak, P.MoveMembers,
    P.ViewChannel, P.SendMessages, P.EmbedLinks,
  );
  const chanPerms = { has: () => true };

  const roles = new Collection();
  const addRole = (id, name, position, { managed = false, permissions = perms() } = {}) => {
    const r = { id, name, position, managed, permissions };
    roles.set(id, r);
    return r;
  };
  addRole('guild-5b', '@everyone', 0);
  addRole('role-verified', 'Verified', 2);
  const lvl5Role = addRole('role-lvl5', 'Level 5 Cafe Regular', 3);
  const lvl10Role = addRole('role-lvl10', 'Level 10 VIP', 4);
  const bdayRole = addRole('role-bday', 'Birthday Star', 5);
  const managedRole = addRole('role-bot', 'Integration Bot', 2, { managed: true });
  const highRole = addRole('role-high', 'Head Admin', 20);
  const rankMap = {};
  for (const [idx, name] of [...RANKS, ACTIVITY].entries()) {
    const r = addRole(`rank-${idx}`, name, 2);
    if (RANKS.includes(name)) rankMap[name] = r.id;
  }

  const channels = new Collection();
  const addChan = (id, name, type = ChannelType.GuildText) => {
    const c = { id, name, type, permissionsFor: () => chanPerms };
    channels.set(id, c);
    return c;
  };
  const verifyChan = addChan('ch-verify', 'verify');
  const levelChan = addChan('ch-level', 'level-ups');
  const auditChan = addChan('ch-audit', 'mod-logs');
  const reportsChan = addChan('ch-reports', 'reports');
  const lobbyChan = addChan('ch-lobby', 'Join Squad', ChannelType.GuildVoice);
  const squadCat = addChan('ch-cat', 'Squads', ChannelType.GuildCategory);

  const guild = {
    id: 'guild-5b',
    name: 'BANORANT CAFE',
    roles: { cache: roles },
    channels: { cache: channels },
    members: { me: { permissions: botPermAll, roles: { highest: { position: 10 } } } },
    autoModerationRules: { fetch: async () => new Collection([['r1', { id: 'r1' }]]) },
  };

  // Builder checks: guild-only and default permissions
  assert.deepEqual(commands.get('logging').data.toJSON().contexts, [InteractionContextType.Guild]);
  assert.equal(commands.get('logging').data.toJSON().default_member_permissions, '8');
  assert.deepEqual(commands.get('levelrewards').data.toJSON().contexts, [InteractionContextType.Guild]);
  assert.equal(commands.get('levelrewards').data.toJSON().default_member_permissions, '8');
  assert.equal(commands.get('birthday').data.toJSON().default_member_permissions, undefined);

  // Fail-closed runtime admin guards for non-admins (including ManageGuild)
  for (const [cmdName, sub, opts] of [
    ['logging', 'status', {}],
    ['levelrewards', 'list', {}],
    ['birthday', 'role', { role: bdayRole }],
    ['birthday', 'clear-role', {}],
  ]) {
    const denied = makeInteraction(client, {
      guild,
      memberPermissions: perms(P.ManageGuild),
      options: {
        getSubcommand: () => sub,
        getRole: () => opts.role ?? null,
      },
    });
    await commands.get(cmdName).execute(denied);
    assert.equal(denied.response.flags, MessageFlags.Ephemeral);
    assert.match(denied.response.content, /administrator|owner/i);
  }

  // Help hides /logging, /levelrewards, and /birthday role|clear-role from non-admins
  const memberViewer = makeInteraction(client, { memberPermissions: perms() });
  const adminViewer = makeInteraction(client, { memberPermissions: perms(P.Administrator) });
  const memberInitial = extractV2Text(await createInitialHelpMenu(client, { interaction: memberViewer }));
  assert.doesNotMatch(memberInitial, /\/logging|\/levelrewards/);
  const adminInitial = extractV2Text(await createInitialHelpMenu(client, { interaction: adminViewer }));
  assert.match(adminInitial, /\/logging/);
  assert.match(adminInitial, /\/levelrewards/);

  const readAllHelp = async (viewer) => {
    const pages = [];
    for (let page = 1; ; page++) {
      const p = await createAllCommandsMenu(page, client, { interaction: viewer });
      pages.push(extractV2Text(p));
      if (page === p.totalPages) return pages.join('\n');
    }
  };
  const memberCatalog = await readAllHelp(memberViewer);
  const adminCatalog = await readAllHelp(adminViewer);
  assert.doesNotMatch(memberCatalog, /birthday (role|clear-role)|\/logging|\/levelrewards/);
  assert.match(adminCatalog, /birthday role/);
  assert.match(adminCatalog, /\/logging/);
  assert.match(adminCatalog, /\/levelrewards/);

  // Helper to run admin slash commands
  const runAdmin = async (cmdName, sub, args = {}) => {
    const i = makeInteraction(client, {
      guild,
      memberPermissions: perms(P.Administrator),
      options: {
        getSubcommand: () => sub,
        getBoolean: (k) => args[k],
        getString: (k) => args[k],
        getChannel: (k) => args[k],
        getInteger: (k) => args[k],
        getRole: (k) => args[k],
      },
    });
    await commands.get(cmdName).execute(i);
    assert.equal(i.deferFlags, MessageFlags.Ephemeral);
    return assertStrictV2(i.response);
  };

  // 1. /logging set audit & reports, status, disable, re-set, enable
  assert.match((await runAdmin('logging', 'set', { type: 'audit', channel: auditChan })).text, /<#ch-audit>/);
  assert.match((await runAdmin('logging', 'set', { type: 'reports', channel: reportsChan })).text, /<#ch-reports>/);
  const logStatus = await runAdmin('logging', 'status');
  assert.match(logStatus.text, /Enabled.*<#ch-audit>.*<#ch-reports>/s);
  await runAdmin('logging', 'disable', { type: 'reports' });
  assert.equal((await getGuildConfig(client, guild.id)).logging.channels.reports, null);
  await runAdmin('logging', 'set', { type: 'reports', channel: reportsChan });
  await runAdmin('logging', 'enable', { enabled: false });
  assert.equal((await getGuildConfig(client, guild.id)).logging.enabled, false);
  await runAdmin('logging', 'enable', { enabled: true });
  assert.equal((await getGuildConfig(client, guild.id)).logging.enabled, true);

  // 2. /levelrewards hierarchy validation + set/list/remove
  assert.match((await runAdmin('levelrewards', 'set', { level: 5, role: highRole })).text, /hierarchy/i);
  assert.match((await runAdmin('levelrewards', 'set', { level: 5, role: managedRole })).text, /managed/i);
  assert.match((await runAdmin('levelrewards', 'set', { level: 5, role: roles.get('guild-5b') })).text, /@everyone/i);

  await runAdmin('levelrewards', 'set', { level: 10, role: lvl10Role });
  await runAdmin('levelrewards', 'set', { level: 5, role: lvl5Role });
  const listCard = await runAdmin('levelrewards', 'list');
  assert.ok(listCard.text.indexOf('Level 5') < listCard.text.indexOf('Level 10'), 'list must be sorted by level');
  assert.match(listCard.text, /<@&role-lvl5>.*<@&role-lvl10>/s);
  await runAdmin('levelrewards', 'remove', { level: 10 });
  assert.deepEqual((await getLevelingConfig(client, guild.id)).roleRewards, { '5': 'role-lvl5' });

  // 3. /birthday role hierarchy validation + set + clear-role + re-set
  assert.match((await runAdmin('birthday', 'role', { role: highRole })).text, /hierarchy/i);
  assert.match((await runAdmin('birthday', 'role', { role: managedRole })).text, /managed/i);
  assert.match((await runAdmin('birthday', 'role', { role: bdayRole })).text, /<@&role-bday>/);
  assert.equal((await getGuildConfig(client, guild.id)).birthdayRoleId, 'role-bday');
  await runAdmin('birthday', 'clear-role');
  assert.equal((await getGuildConfig(client, guild.id)).birthdayRoleId, null);
  await runAdmin('birthday', 'role', { role: bdayRole });

  // 4. Configure remaining serverAudit items and verify 100% PASS (zero WARN, zero FAIL)
  await db.set(getRankRolesKey(guild.id), rankMap);
  await db.set(getJoinToCreateConfigKey(guild.id), { lobbyId: lobbyChan.id, categoryId: squadCat.id });
  await updateGuildConfig(client, guild.id, {
    verification: { enabled: true, channelId: verifyChan.id },
  });
  const lvlCfg = await getLevelingConfig(client, guild.id);
  lvlCfg.levelUpChannel = levelChan.id;
  await updateGuildConfig(client, guild.id, { leveling: lvlCfg });

  const fullConfig = await getGuildConfig(client, guild.id);
  const auditReport = await checkServer({ guild, client }, fullConfig);
  assert.doesNotMatch(auditReport.content, /\*\*WARN\*\*|\*\*FAIL\*\*/, auditReport.content);
  assert.match(auditReport.content, /\*\*PASS\*\* · Level rewards/);
  assert.match(auditReport.content, /\*\*PASS\*\* · Birthday role/);
  assert.match(auditReport.content, /\*\*PASS\*\* · Logging · audit <#ch-audit>/);
  assert.match(auditReport.content, /\*\*PASS\*\* · Logging · reports <#ch-reports>/);

  // Simultaneous saves must merge into one guild document, including nested keys.
  await db.delete('guild:' + guild.id + ':config');
  await Promise.all([
    runAdmin('logging', 'set', { type: 'audit', channel: auditChan }),
    runAdmin('logging', 'set', { type: 'reports', channel: reportsChan }),
    runAdmin('levelrewards', 'set', { level: 5, role: lvl5Role }),
    runAdmin('levelrewards', 'set', { level: 10, role: lvl10Role }),
    runAdmin('birthday', 'role', { role: bdayRole }),
  ]);
  const stored = await db.get('guild:' + guild.id + ':config');
  assert.deepEqual(stored.logging.channels, { audit: auditChan.id, reports: reportsChan.id, applications: null });
  assert.equal(stored.birthdayRoleId, bdayRole.id);
  assert.deepEqual(stored.leveling.roleRewards, { 5: lvl5Role.id, 10: lvl10Role.id });
  assert.equal(stored.leveling.enabled, true);
});

test('startup only prunes confirmed missing rewards that have not been replaced', async () => {
  const db = new MemoryStorage();
  const guild = { id: 'guild-5b', roles: { cache: new Map() } };
  const client = { db, guilds: { cache: new Map([[guild.id, guild]]) } };
  await updateGuildConfig(client, guild.id, { leveling: { roleRewards: { 5: 'old', 10: 'gone' } } });
  guild.roles.fetch = async () => { throw new Error('Discord unavailable'); };
  assert.equal((await reconcileLevelRoles(client)).errors, 1);
  assert.deepEqual((await getLevelingConfig(client, guild.id)).roleRewards, { 5: 'old', 10: 'gone' });
  guild.roles.fetch = async id => {
    if (id === 'old') {
      await commands.get('levelrewards').execute(makeInteraction(client, {
        guild, memberPermissions: perms(P.Administrator),
        options: { getSubcommand: () => 'set', getInteger: () => 5, getRole: () => ({ id: 'new' }) },
      }));
    }
    return null;
  };
  assert.equal((await reconcileLevelRoles(client)).prunedRewardEntries, 1);
  assert.deepEqual((await getLevelingConfig(client, guild.id)).roleRewards, { 5: 'new' });
});

test('5B | Welcome & Goodbye V2 cards render avatars, member counts, hints, and still skip bots', async () => {
  const db = new MemoryStorage();
  const sent = [];
  const welcomeChan = {
    id: 'ch-welcome',
    name: 'welcome',
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => { sent.push(payload); return { id: 'm1' }; },
  };
  const verifyChan = { id: 'ch-verify', name: 'verify' };
  const guild = {
    id: 'g-wel',
    name: 'BANORANT CAFE',
    memberCount: 420,
    members: { me: {} },
    channels: { cache: new Collection([['ch-welcome', welcomeChan], ['ch-verify', verifyChan]]) },
  };
  const client = { db };

  await saveWelcomeConfig(client, guild.id, {
    enabled: true,
    channelId: welcomeChan.id,
    welcomeMessage: 'Grab a coffee {user} at {server}!',
    welcomePing: true,
    goodbyeEnabled: true,
    goodbyeChannelId: welcomeChan.id,
    leaveMessage: '{user.tag} logged off.',
  });

  // Bots must skip welcome/goodbye completely
  const getSpy = mock.method(db, 'get');
  await guildMemberAdd.execute({ user: { bot: true }, guild, client });
  await guildMemberRemove.execute({ user: { bot: true }, guild, client });
  assert.equal(getSpy.mock.callCount(), 0);
  getSpy.mock.restore();

  const member = {
    client,
    guild,
    displayName: 'ReynaMain',
    displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/99/reyna.png',
    user: {
      id: 'u-99',
      bot: false,
      username: 'ReynaMain',
      tag: 'ReynaMain#0001',
      toString: () => '<@u-99>',
      displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/99/reyna.png',
    },
  };

  await guildMemberAdd.execute(member);
  const welcomeV2 = assertStrictV2(sent[0]);
  assert.match(welcomeV2.text, /Grab a coffee <@u-99> at BANORANT CAFE!.*<#ch-verify>.*Member #420/s);
  assert.equal(welcomeV2.serialized[0].components[0].type, ComponentType.Section);
  assert.equal(welcomeV2.serialized[0].components[0].accessory.type, ComponentType.Thumbnail);

  await guildMemberRemove.execute(member);
  const goodbyeV2 = assertStrictV2(sent[1]);
  assert.match(goodbyeV2.text, /ReynaMain#0001 logged off.*420 members remaining/s);
  assert.equal(goodbyeV2.serialized[0].components[0].type, ComponentType.Section);
});

test('5B | Level-Up announcements and /checklevel render V2 cards with progress bars and unlocked role rewards', async () => {
  const db = new MemoryStorage();
  const sent = [];
  const levelChan = {
    id: 'ch-lvl',
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => { sent.push(payload); return { id: 'lvl-msg' }; },
  };
  const rewardRole = { id: 'role-lvl1', name: 'Cafe Initiate' };
  const addedRoles = [];
  const guild = {
    id: 'g-lvl',
    name: 'BANORANT CAFE',
    channels: { cache: new Collection([['ch-lvl', levelChan]]) },
    roles: { cache: new Collection([['role-lvl1', rewardRole]]) },
    members: { me: {} },
  };
  const client = { db, guilds: { cache: new Collection([[guild.id, guild]]) } };

  await updateGuildConfig(client, guild.id, {
    leveling: {
      enabled: true,
      xpCooldown: 0,
      announceLevelUp: true,
      levelUpChannel: levelChan.id,
      levelUpMessage: 'GG {user}, you hit Level {level}!',
      roleRewards: { 1: 'role-lvl1', 5: 'role-lvl5' },
    },
  });

  const member = {
    id: 'u-lvl',
    displayName: 'JettMain',
    toString: () => '<@u-lvl>',
    displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/u-lvl/jett.png',
    user: {
      id: 'u-lvl',
      tag: 'JettMain#0001',
      username: 'JettMain',
      displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/u-lvl/jett.png',
    },
    roles: {
      cache: new Collection(),
      add: async (role) => { addedRoles.push(role.id); },
    },
  };

  // Level 0 -> 1 needs 50 XP; award 75 XP -> Level 1 with 25/105 XP
  const res = await addXp(client, guild, member, 75);
  assert.equal(res.leveledUp, true);
  assert.equal(res.level, 1);
  assert.deepEqual(addedRoles, ['role-lvl1']);
  assert.equal(sent.length, 1);
  const lvlUpV2 = assertStrictV2(sent[0]);
  assert.match(lvlUpV2.text, /GG <@u-lvl>, you hit Level 1!.*Level 1.*80 XP.*[▰▱]{12}.*25 \/ 105 XP.*<@&role-lvl1>/s);
  assert.equal(lvlUpV2.serialized[0].components[0].accessory.type, ComponentType.Thumbnail);

  // /checklevel V2 card
  const checkInter = makeInteraction(client, {
    guildId: guild.id,
    guild,
    options: {
      getUser: () => member.user,
      getMember: () => member,
    },
  });
  await commands.get('checklevel').execute(checkInter);
  const checkV2 = assertStrictV2(checkInter.response, { ephemeral: true });
  assert.match(checkV2.text, /JettMain.*Level 1.*25 \/ 105 XP.*80 XP.*<@&role-lvl1>.*<@&role-lvl5>/s);
});

test('5B | Polls render V2 cards with bars, preserved customIds, 20-option budget, and legacy pre-V2 edit safety', async () => {
  const db = new MemoryStorage();
  const sent = [];
  const channel = {
    id: 'ch-poll',
    isTextBased: () => true,
    send: async (payload) => { sent.push(payload); return { id: 'msg-poll' }; },
  };
  const client = { db, channels: { fetch: async () => channel } };

  // Create a 20-option poll via poll_modal to verify <=40 components & <=4000 chars
  const twentyOptions = Array.from({ length: 20 }, (_, i) => `Agent ${i + 1}`).join('\n');
  const modalInter = makeInteraction(client, {
    customId: 'poll_modal:ch-poll|1|embed|keep',
    guild: { channels: { cache: new Collection([['ch-poll', channel]]) } },
    memberPermissions: perms(P.Administrator),
    fields: {
      getTextInputValue: (k) => ({
        question: 'Best VALORANT agent?',
        options: twentyOptions,
        minutes: '60',
        settings: '',
      }[k] ?? ''),
    },
  });
  await pollModal.execute(modalInter);
  assert.equal(sent.length, 1);
  const pollV2 = assertStrictV2(sent[0]);
  assert.match(pollV2.text, /Best VALORANT agent\?.*Agent 1.*Agent 20.*\*\*0\*\* total votes/s);
  const customIds = pollV2.controls.map((c) => c.custom_id);
  assert.equal(customIds.filter((id) => id.startsWith('poll_vote:')).length, 20);
  assert.equal(customIds.filter((id) => id.startsWith('poll_edit:')).length, 1);
  assert.equal(customIds.filter((id) => id.startsWith('poll_end:')).length, 1);

  // Vote on V2 poll updates live counts and percentage bar
  const pollId = customIds[0].split(':')[1];
  const voteInter = makeInteraction(client, {
    customId: `poll_vote:${pollId}:0`,
    message: { id: 'msg-poll', flags: { has: (f) => f === MessageFlags.IsComponentsV2 } },
  });
  await pollVote.execute(voteInter, client);
  const votedV2 = assertStrictV2(voteInter.response);
  assert.match(votedV2.text, /Agent 1.*\n`▰{10}` \*\*1\*\* · 100%.*\*\*1\*\* total vote/s);

  // Legacy pre-V2 poll edit safety: (a) message flags missing IsComponentsV2, (b) 50035 fallback
  const legacyEdits = [];
  const legacyMsgByFlags = {
    id: 'msg-legacy-1',
    flags: { has: () => false },
    edit: async (payload) => { legacyEdits.push(payload); },
  };
  const legacyPoll = {
    id: 'legacy-1',
    guildId: 'guild-5b',
    channelId: 'ch-legacy',
    messageId: 'msg-legacy-1',
    question: 'Legacy Question?',
    displayStyle: 'embed',
    showCounts: true,
    endsAt: Date.now() + 60_000,
    options: [{ id: 0, label: 'Yes', votes: ['u1'] }, { id: 1, label: 'No', votes: [] }],
  };
  await polls.savePoll(client, legacyPoll);
  client.channels.fetch = async () => ({
    isTextBased: () => true,
    messages: { fetch: async () => legacyMsgByFlags },
  });
  assert.equal(await polls.syncPollMessage(client, legacyPoll), true);
  assert.ok(Array.isArray(legacyEdits[0].embeds) && legacyEdits[0].embeds.length === 1);
  assert.equal(legacyEdits[0].flags, undefined);

  // 50035 fallback when flags aren't cached on message object
  let attempts = 0;
  const legacyMsg50035 = {
    id: 'msg-legacy-1',
    edit: async (payload) => {
      attempts += 1;
      if (attempts === 1 && (payload.flags & MessageFlags.IsComponentsV2)) {
        throw Object.assign(new Error('Invalid Form Body'), { code: 50035 });
      }
      legacyEdits.push(payload);
    },
  };
  client.channels.fetch = async () => ({
    isTextBased: () => true,
    messages: { fetch: async () => legacyMsg50035 },
  });
  assert.equal(await polls.syncPollMessage(client, legacyPoll), true);
  assert.equal(attempts, 2);
  assert.ok(Array.isArray(legacyEdits[1].embeds) && legacyEdits[1].embeds.length === 1);
});

test('5B | a rejected V2 poll or giveaway edit cannot fall back to embeds', async () => {
  const error = Object.assign(new Error('Invalid Form Body'), { code: 50035 });
  const message = { id: 'm', flags: MessageFlags.IsComponentsV2, edit: mock.fn(async () => { throw error; }) };
  const channel = { isTextBased: () => true, messages: { fetch: async () => message } };
  const client = { db: new MemoryStorage(), channels: { fetch: async () => channel } };
  const record = { id: 'item', guildId: 'guild-5b', channelId: 'c', messageId: 'm', endsAt: Date.now() + 60000 };
  const poll = { ...record, question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] };
  await polls.savePoll(client, poll);
  await assert.rejects(polls.syncPollMessage(client, poll), error);
  const i = makeInteraction(client, { message, editReply: message.edit });
  assert.match(await polls.votePoll(client, 'item', '0', i), /Vote saved/);
  await client.db.set('giveaway:item', { ...record, entrants: ['user'], prize: 'Badge' });
  await assert.rejects(endSimpleGiveaway(client, 'item'), error);
  assert.equal(message.edit.mock.callCount(), 3);
  for (const call of message.edit.mock.calls) assertStrictV2(call.arguments[0]);
});

test('5B | a delayed giveaway entry refresh finishes before the closing edit', async () => {
  let signalEntry, release;
  const entered = new Promise(resolve => { signalEntry = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const edits = [];
  const message = {
    id: 'm', flags: MessageFlags.IsComponentsV2,
    async edit(payload) {
      const { controls } = assertStrictV2(payload);
      if (controls.length) {
        signalEntry();
        await pending;
      }
      edits.push(controls.length);
    },
  };
  const channel = { messages: { fetch: async () => message }, send: async () => ({ id: 'announcement' }) };
  const client = { db: new MemoryStorage(), channels: { fetch: async () => channel } };
  await client.db.set('giveaway:item', {
    id: 'item', guildId: 'guild-5b', channelId: 'c', messageId: 'm', prize: 'Badge', endsAt: Date.now() + 60000,
  });
  const entry = gwEnter.execute(makeInteraction(client, { message, customId: 'gw_enter:item' }), client);
  await entered;
  const close = endSimpleGiveaway(client, 'item');
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([entry, close]);
  assert.deepEqual(edits, [1, 0]);
});

test('5B | Giveaways render V2 cards, preserve gw_enter, refresh entries, announce winners in V2, and handle legacy pre-V2 safely', async () => {
  const db = new MemoryStorage();
  const sent = [];
  const edited = [];
  const channel = {
    id: 'ch-gw',
    isTextBased: () => true,
    send: async (payload) => {
      sent.push(payload);
      return {
        id: `msg-gw-${sent.length}`,
        delete: async () => {},
        edit: async (p) => { edited.push(p); },
      };
    },
    messages: {
      fetch: async () => ({
        id: 'msg-gw-1',
        flags: { has: (f) => f === MessageFlags.IsComponentsV2 },
        edit: async (p) => { edited.push(p); },
      }),
    },
  };
  const client = { db, channels: { fetch: async () => channel } };

  // Create draft via /giveaway then submit giveaway_modal
  const slashInter = makeInteraction(client, {
    guild: { channels: { cache: new Collection([['ch-gw', channel]]) } },
    memberPermissions: perms(P.Administrator),
    options: {
      getChannel: () => channel,
      getInteger: () => null,
      getRole: () => null,
      getUser: () => null,
    },
    showModal: (modal) => { slashInter.modalId = modal.toJSON().custom_id; },
  });
  await commands.get('giveaway').execute(slashInter);

  const modalInter = makeInteraction(client, {
    id: 'gw-5b',
    customId: slashInter.modalId,
    guild: { channels: { cache: new Collection([['ch-gw', channel]]) } },
    memberPermissions: perms(P.Administrator),
    fields: {
      getTextInputValue: (k) => ({
        prize: '2,050 VP Gift Card',
        duration: '2h',
        winners: '1',
        description: 'Good luck BANORANT CAFE!',
      }[k] ?? ''),
    },
  });
  await giveawayModal.execute(modalInter);
  assert.equal(sent.length, 1);
  const gwCard = assertStrictV2(sent[0]);
  assert.match(gwCard.text, /2,050 VP Gift Card.*Hosted by:.*<@user-1>.*Winners:.*\*\*1\*\*.*Entries:.*\*\*0\*\*.*<t:\d+:R>/s);
  assert.deepEqual(gwCard.controls.map((c) => c.custom_id), ['gw_enter:gw-5b']);

  // Enter via gw_enter refreshes the V2 card entry count
  const enterEdits = [];
  const enterInter = makeInteraction(client, {
    customId: 'gw_enter:gw-5b',
    user: { id: 'entrant-1', tag: 'Entrant#0001' },
    member: { id: 'entrant-1', roles: { cache: new Collection() } },
    message: {
      flags: { has: (f) => f === MessageFlags.IsComponentsV2 },
      edit: async (p) => { enterEdits.push(p); },
    },
  });
  await gwEnter.execute(enterInter, client);
  assert.match(enterInter.response.content, /You're in! \(\*\*1\*\* entries\)/);
  assert.equal(enterEdits.length, 1);
  assert.match(assertStrictV2(enterEdits[0]).text, /Entries:\*\* \*\*1\*\*/);

  // Close V2 giveaway: updates original message to ended V2 card & sends V2 winner announcement
  await endSimpleGiveaway(client, 'gw-5b', false);
  assert.equal(edited.length, 1);
  const endedCard = assertStrictV2(edited[0]);
  assert.match(endedCard.text, /Giveaway Ended.*2,050 VP Gift Card.*<@entrant-1>/s);
  assert.equal(endedCard.controls.length, 0);

  assert.equal(sent.length, 2);
  const winnerCard = assertStrictV2(sent[1]);
  assert.match(winnerCard.text, /Congratulations <@entrant-1>.*2,050 VP Gift Card/s);
  assert.deepEqual(winnerCard.allowedMentions ?? sent[1].allowedMentions, { users: ['entrant-1'] });

  // Legacy pre-V2 active giveaway: gw_enter skips V2 edit & closeGiveaway falls back cleanly on 50035
  const legacyEdits = [];
  await db.set('giveaway:gw-legacy', {
    id: 'gw-legacy',
    guildId: 'guild-5b',
    channelId: 'ch-gw-legacy',
    messageId: 'msg-legacy-gw',
    prize: 'Legacy Skin',
    winnerCount: 1,
    hostId: 'user-1',
    endsAt: Date.now() + 60_000,
    entrants: [],
    participants: [],
    ended: false,
  });
  const legacyEnterMsg = {
    flags: { has: () => false },
    edit: mock.fn(async () => { throw new Error('Should not V2-edit legacy giveaway on entry'); }),
  };
  const legacyEnterInter = makeInteraction(client, {
    customId: 'gw_enter:gw-legacy',
    user: { id: 'entrant-2' },
    member: { id: 'entrant-2', roles: { cache: new Collection() } },
    message: legacyEnterMsg,
  });
  await gwEnter.execute(legacyEnterInter, client);
  assert.equal(legacyEnterMsg.edit.mock.callCount(), 0);
  assert.match(legacyEnterInter.response.content, /You're in!/);

  let gwAttempts = 0;
  client.channels.fetch = async () => ({
    send: async (p) => { sent.push(p); return { id: 'win-legacy' }; },
    messages: {
      fetch: async () => ({
        id: 'msg-legacy-gw',
        edit: async (p) => {
          gwAttempts += 1;
          if (gwAttempts === 1 && (p.flags & MessageFlags.IsComponentsV2)) {
            throw Object.assign(new Error('Invalid Form Body'), { code: 50035 });
          }
          legacyEdits.push(p);
        },
      }),
    },
  });
  await endSimpleGiveaway(client, 'gw-legacy', false);
  assert.equal(gwAttempts, 2);
  assert.ok(Array.isArray(legacyEdits[0].embeds) && legacyEdits[0].embeds.length === 1);
  // Also verify buildGiveawayCardPayload helper directly
  const direct = buildGiveawayCardPayload({ id: 'x', prize: 'Test', hostId: 'h', winners: 2, endsAt: Date.now() + 5000, entrants: ['a'] });
  assertStrictV2(direct);
});

test('5B | /valorant, /crosshair get & list, /birthday view, and /ranklink roles serialize cleanly as V2', async () => {
  const db = new MemoryStorage();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const client = {
    db,
    valorantApi: createValorantApi({
      key: 'mock-key',
      fetchImpl: async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }),
    }),
  };

  // 1. /valorant (agent, map, weapon, pool, role, comp)
  for (const [sub, arg] of [
    ['agent', 'Veto'],
    ['map', 'Corrode'],
    ['weapon', 'Warden'],
    ['pool', null],
    ['role', null],
    ['comp', null],
  ]) {
    const i = makeInteraction(client, {
      options: { getSubcommand: () => sub, getString: () => arg },
    });
    await commands.get('valorant').execute(i);
    const v2 = assertStrictV2(i.response);
    if (sub === 'agent') assert.match(v2.text, /Veto.*Sentinel.*Signature.*Ultimate.*Abilities/s);
    if (sub === 'map') assert.match(v2.text, /Corrode.*Active competitive pool/s);
    if (sub === 'weapon') assert.match(v2.text, /Warden.*2,900cr.*200 head \/ 50 body \/ 42 leg/s);
    if (sub === 'pool') assert.match(v2.text, /Active \(7\).*Out of rotation \(6\)/s);
  }

  // 2. /crosshair save -> list -> get (with PNG attachment alongside IsComponentsV2)
  const code = '0;P;c;1;o;1;0t;1;0l;2;0o;2;0a;1;0f;0;1b;0';
  const saveInter = makeInteraction(client, {
    options: {
      getSubcommand: () => 'save',
      getString: (k) => ({ name: 'cafe-dot', code, scope: 'personal' }[k] ?? null),
    },
  });
  await commands.get('crosshair').execute(saveInter);
  assert.match(saveInter.response.content, /Saved/);

  const listInter = makeInteraction(client, {
    options: {
      getSubcommand: () => 'list',
      getString: (k) => (k === 'scope' ? 'personal' : null),
    },
  });
  await commands.get('crosshair').execute(listInter);
  assert.match(assertStrictV2(listInter.response).text, /Personal Crosshairs.*cafe-dot/s);

  const getInter = makeInteraction(client, {
    options: {
      getSubcommand: () => 'get',
      getString: (k) => (k === 'name' ? 'personal:cafe-dot' : null),
    },
  });
  await commands.get('crosshair').execute(getInter);
  const getV2 = assertStrictV2(getInter.response, { allowFiles: true });
  assert.match(getV2.text, /cafe-dot/);
  assert.ok(getV2.text.includes(code));
  assert.equal(getInter.response.files[0].name, 'crosshair.png');
  const gallery = getInter.response.components.map(c => c.toJSON()).find(c => c.type === ComponentType.MediaGallery);
  assert.equal(gallery.items[0].media.url, 'attachment://' + getInter.response.files[0].name);
  const retry = makeInteraction(client, {
    options: getInter.options,
    async editReply(payload) {
      if (payload.files) throw Object.assign(new Error('Invalid Form Body'), { code: 50035 });
      return payload;
    },
  });
  const plain = await commands.get('crosshair').execute(retry);
  assert.equal(assertStrictV2(plain).text, extractV2Text(getInter.response));
  assert.doesNotMatch(JSON.stringify(plain), /attachment:\/\//);

  // 3. /birthday view (unset and set)
  const bdayEmpty = makeInteraction(client, {
    options: { getSubcommand: () => 'view' },
  });
  await commands.get('birthday').execute(bdayEmpty);
  assert.match(assertStrictV2(bdayEmpty.response).text, /No birthday is saved/i);

  const bdaySet = makeInteraction(client, {
    member: {
      id: 'user-1',
      guild: { members: { me: { permissions: perms() } }, roles: { cache: new Collection() } },
      roles: { cache: new Collection() },
    },
    options: {
      getSubcommand: () => 'set',
      getInteger: (k) => ({ year: 2002, month: 6, day: 15 }[k]),
    },
  });
  await commands.get('birthday').execute(bdaySet);

  const bdayView = makeInteraction(client, {
    options: { getSubcommand: () => 'view' },
  });
  await commands.get('birthday').execute(bdayView);
  const bdayV2 = assertStrictV2(bdayView.response);
  assert.match(bdayV2.text, /2002-June 15.*Age:/s);
  assert.equal(bdayV2.serialized[0].components[0].accessory.type, ComponentType.Thumbnail);

  // 4. /ranklink roles
  const rolesCache = new Collection([['r-gold', { id: 'r-gold', name: 'Gold', position: 2, permissions: perms() }]]);
  const rankGuild = {
    id: 'guild-5b',
    name: 'BANORANT CAFE',
    roles: { cache: rolesCache },
    members: { me: { permissions: perms(P.ManageRoles), roles: { highest: { position: 10 } } } },
  };
  const rankRolesInter = makeInteraction(client, {
    guild: rankGuild,
    memberPermissions: perms(P.ManageGuild),
    options: { getSubcommand: () => 'roles' },
  });
  await commands.get('ranklink').execute(rankRolesInter);
  const rankRolesV2 = assertStrictV2(rankRolesInter.response);
  assert.match(rankRolesV2.text, /VALORANT Rank Roles.*1 \/ 10/s);
  assert.match(rankRolesV2.text, /\*\*Gold\*\* → <@&r-gold>/);
});
