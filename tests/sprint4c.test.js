import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  Client,
  Collection,
  MessageFlags,
  MessagePayload,
  PermissionFlagsBits as P,
  PermissionsBitField,
} from 'discord.js';
import { MongoClient } from 'mongodb';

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

import {
  ActionRowBuilder,
  ButtonBuilder,
  ComponentType,
  V2_COLORS,
  V2_LIMITS,
  buildV2Payload,
  countV2Components,
  countV2TextChars,
  createContainer,
  enforceTextBudget,
  extractV2InteractiveComponents,
  extractV2Text,
  section,
  separator,
  textDisplay,
  thumbnail,
  validateV2Components,
} from '../src/utils/componentsV2.js';
import {
  ControlPanelTracker,
  MUSIC_BUTTON_IDS,
  buildControlPanelPayload,
  buildNowPlayingPayload,
  buildQueuePayload,
} from '../src/music/controlPanel.js';
import { partyCard } from '../src/services/lfg.js';
import lfgCommand from '../src/commands/valorant/lfg.js';
import valostatsCommand, { buildValoStatsPayload } from '../src/commands/valorant/valostats.js';
import leaderboardCommand, {
  LEADERBOARD_BUTTON_PREFIX,
  buildLeaderboardPayload,
} from '../src/commands/Core/leaderboard.js';
import botstatusCommand from '../src/commands/Core/botstatus.js';
import helpCommand, { createInitialHelpMenu } from '../src/commands/Core/help.js';
import { InteractionHelper } from '../src/utils/interactionHelper.js';
import {
  createAllCommandsMenu,
  createCategoryCommandsMenu,
} from '../src/handlers/help/helpSelectMenus.js';
import { getPaginationInfo } from '../src/handlers/help/helpButtons.js';
import verifyCommand, { buildVerifyPanelPayload } from '../src/commands/Verification/verify.js';
import { getDefaultVerifyConfig } from '../src/services/verifyConfig.js';
import { createValorantApi } from '../src/services/valorantApi.js';
import { loadCommands } from '../src/handlers/loaders/commandLoader.js';
import loadInteractions from '../src/handlers/loaders/interactions.js';
import interactionCreate from '../src/events/interactionCreate.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getUserLevelKey } from '../src/utils/database/keys.js';

function assertStrictV2Payload(payload, { ephemeral = false, edit = false, label = 'panel' } = {}) {
  assert.ok(payload && typeof payload === 'object', `${label}: payload must be an object`);
  assert.ok(
    (payload.flags & MessageFlags.IsComponentsV2) === MessageFlags.IsComponentsV2,
    `${label}: MessageFlags.IsComponentsV2 must be set`,
  );
  if (ephemeral) {
    assert.ok(
      (payload.flags & MessageFlags.Ephemeral) === MessageFlags.Ephemeral,
      `${label}: MessageFlags.Ephemeral must be preserved alongside IsComponentsV2`,
    );
  } else {
    assert.equal(
      payload.flags & MessageFlags.Ephemeral,
      0,
      `${label}: public panel must not set Ephemeral`,
    );
  }

  if (edit) assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.equal('content' in payload, false, `${label}: unexpected legacy content key`);
  assert.equal('embeds' in payload, false, `${label}: unexpected legacy embeds key`);
  const wire = JSON.parse(JSON.stringify(MessagePayload.create({ client: { options: {} } }, payload).resolveBody().body));
  assert.equal(wire.flags, payload.flags);
  assert.equal('content' in wire || 'embeds' in wire, false);
  assert.equal(wire.components[0].type, ComponentType.Container);

  assert.ok(Array.isArray(payload.components) && payload.components.length >= 1, `${label}: components required`);

  // Ensure every top-level component serializes cleanly via .toJSON()
  const serialized = payload.components.map((c) => {
    assert.equal(typeof c.toJSON, 'function', `${label}: component must be a builder with .toJSON()`);
    return c.toJSON();
  });
  assert.equal(serialized[0].type, ComponentType.Container, `${label}: top-level component must be Container`);

  // Enforce Discord V2 and AGENTS.md limits
  const totalComponents = countV2Components(serialized);
  const totalChars = countV2TextChars(serialized);
  assert.ok(
    totalComponents <= V2_LIMITS.MAX_COMPONENTS,
    `${label}: total components ${totalComponents} exceeds ${V2_LIMITS.MAX_COMPONENTS}`,
  );
  assert.ok(
    totalChars > 0 && totalChars <= V2_LIMITS.MAX_TEXT_DISPLAY_CHARS,
    `${label}: total TextDisplay chars ${totalChars} must be 1..${V2_LIMITS.MAX_TEXT_DISPLAY_CHARS}`,
  );

  validateV2Components(serialized);

  const interactive = extractV2InteractiveComponents(serialized);
  for (const item of interactive) {
    if (item.custom_id) {
      assert.ok(item.custom_id.length <= 100, `${label}: custom_id exceeds 100 chars`);
    }
    if (item.label) {
      assert.ok(item.label.length <= 45, `${label}: label exceeds 45 chars`);
    }
    if (Array.isArray(item.options)) {
      assert.ok(item.options.length <= 25, `${label}: select options exceed 25`);
      for (const opt of item.options) {
        assert.ok(opt.label.length <= 45, `${label}: select option label exceeds 45 chars`);
        if (opt.description) {
          assert.ok(opt.description.length <= 100, `${label}: select option description exceeds 100 chars`);
        }
      }
    }
  }

  return { serialized, interactive, text: extractV2Text(serialized) };
}

test('Sprint 4C | componentsV2 helper enforces accent colors, 4000-char text budget, 40-component cap, and send vs edit flags', () => {
  assert.equal(MessageFlags.IsComponentsV2, 32768);

  // Oversized text across multiple blocks is automatically trimmed to <= 4000 chars
  const hugeContainer = createContainer({
    accentColor: 'music',
    components: [
      textDisplay('Header: ' + 'A'.repeat(2500)),
      separator(),
      textDisplay('Body: ' + 'B'.repeat(2500)),
    ],
  });
  enforceTextBudget(hugeContainer);
  assert.ok(countV2TextChars([hugeContainer]) <= 4000);

  const sendPayload = buildV2Payload(hugeContainer);
  assertStrictV2Payload(sendPayload, { ephemeral: false, edit: false, label: 'helper-send' });
  assert.equal(sendPayload.components[0].toJSON().accent_color, V2_COLORS.music);

  const privateSend = buildV2Payload(hugeContainer, { ephemeral: true });
  assertStrictV2Payload(privateSend, { ephemeral: true, edit: false, label: 'helper-private' });

  const editPayload = buildV2Payload(hugeContainer, { edit: true, ephemeral: true });
  assertStrictV2Payload(editPayload, { ephemeral: false, edit: true, label: 'helper-edit' });

  // Rejects > 40 total components
  const tooMany = Array.from({ length: 40 }, () => textDisplay('item'));
  assert.throws(() => createContainer({ components: tooMany }), /exceeds 40 total components/);

  // Rejects > 45-char button label and > 100-char customId
  assert.throws(
    () => validateV2Components([
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ok').setLabel('X'.repeat(46)).setStyle(1),
      ),
    ]),
    /exceeds 45 chars/,
  );
  assert.throws(
    () => validateV2Components([
      { type: ComponentType.ActionRow, components: [{ type: ComponentType.Button, custom_id: 'a'.repeat(101), label: 'Ok', style: 1 }] },
    ]),
    /exceeds 100 chars/,
  );
});

test('Sprint 4C | all 7 upgraded panels serialize cleanly with V2 limits, accent colors, and preserved customIds', async () => {
  // 1. Music Now Playing (with HTTPS artwork, without artwork, idle) + /queue + /nowplaying
  const mockPlayer = {
    guildId: 'g1',
    voiceChannelId: 'v1',
    textChannelId: 't1',
    volume: 75,
    repeatMode: 'queue',
    paused: false,
    position: 60_000,
    getData: (k) => (k === 'autoplay' ? true : undefined),
    queue: {
      current: {
        info: {
          title: 'Die For You (feat. Grabbitz)',
          author: 'VALORANT',
          duration: 211_000,
          uri: 'https://youtube.com/watch?v=h7MYJghRWt0',
          artworkUrl: 'https://cdn.example.com/art.png',
          isStream: false,
        },
        requester: { id: '123456789012345678' },
      },
      tracks: Array.from({ length: 14 }, (_, idx) => ({
        info: { title: `Track ${idx + 1}`, duration: 180_000, isStream: false },
      })),
    },
  };

  const musicPanel = buildControlPanelPayload(mockPlayer, { autoplay: true, stay247: { enabled: true } });
  const musicInfo = assertStrictV2Payload(musicPanel, { label: 'music-control-panel' });
  assert.equal(musicInfo.serialized[0].accent_color, V2_COLORS.music);
  assert.equal(musicInfo.serialized[0].components[0].type, ComponentType.Section);
  assert.equal(musicInfo.serialized[0].components[0].accessory.type, ComponentType.Thumbnail);
  assert.deepEqual(
    musicInfo.interactive.map((b) => b.custom_id),
    Object.values(MUSIC_BUTTON_IDS),
  );

  const musicNoArt = buildControlPanelPayload({
    ...mockPlayer,
    paused: true,
    queue: { ...mockPlayer.queue, current: { ...mockPlayer.queue.current, info: { ...mockPlayer.queue.current.info, artworkUrl: 'http://insecure.example/art.png' } } },
  });
  const musicNoArtInfo = assertStrictV2Payload(musicNoArt, { label: 'music-paused-no-art' });
  assert.equal(musicNoArtInfo.serialized[0].accent_color, V2_COLORS.warning);
  assert.equal(musicNoArtInfo.serialized[0].components.some((c) => c.type === ComponentType.Section), false);

  const musicIdle = buildControlPanelPayload(null);
  assertStrictV2Payload(musicIdle, { label: 'music-idle' });

  const nowPlayingOnly = buildNowPlayingPayload(mockPlayer);
  assertStrictV2Payload(nowPlayingOnly, { label: 'music-nowplaying' });

  const queuePublic = buildQueuePayload(mockPlayer, 1);
  assertStrictV2Payload(queuePublic, { ephemeral: false, label: 'music-queue-public' });
  const queueEphemeral = buildQueuePayload(mockPlayer, 2, 10, { ephemeral: true });
  const queueEphInfo = assertStrictV2Payload(queueEphemeral, { ephemeral: true, label: 'music-queue-ephemeral' });
  assert.match(queueEphInfo.text, /Page 2 of 2/);

  // 2. /lfg party card (active, full, closed, expired)
  const party = {
    id: 'party123',
    guildId: 'g1',
    channelId: 'c1',
    leader: '100',
    members: ['100', '200'],
    capacity: 5,
    mode: 'Competitive',
    region: 'SG',
    minRank: 'Gold',
    maxRank: 'Diamond',
    note: 'Mic required',
    expiresAt: Date.now() + 1800_000,
  };
  const lfgSend = partyCard(party);
  const lfgInfo = assertStrictV2Payload(lfgSend, { label: 'lfg-active' });
  assert.deepEqual(lfgSend.allowedMentions, { parse: [] });
  assert.deepEqual(
    lfgInfo.interactive.map((b) => b.custom_id),
    ['lfg:join:party123', 'lfg:leave:party123', 'lfg:ping:party123', 'lfg:close:party123'],
  );
  assert.match(lfgInfo.text, /Open slot/);

  const lfgClosed = partyCard(party, 'Closed', { edit: true });
  const lfgClosedInfo = assertStrictV2Payload(lfgClosed, { edit: true, label: 'lfg-closed' });
  assert.equal(lfgClosedInfo.interactive.length, 0);

  // 3. /valostats (with card thumbnail & without)
  const valoStats = buildValoStatsPayload({
    profile: { name: 'TenZ', tag: '00005', region: 'ap', platform: 'pc' },
    account: { account_level: 210, card: { small: 'https://media.valorant-api.com/playercards/test/smallart.png' } },
    mmr: { current: { tier: { name: 'Radiant' }, rr: 980 }, peak: { tier: { name: 'Radiant' } } },
    matchSummary: { results: ['W', 'W', 'L', 'W', 'W'], wins: 4, losses: 1, kills: 112, deaths: 64, assists: 30, error: null },
  });
  const valoInfo = assertStrictV2Payload(valoStats, { edit: true, label: 'valostats' });
  assert.equal(valoInfo.serialized[0].components[0].type, ComponentType.Section);
  assert.match(valoInfo.text, /Radiant.*980 RR.*4W 1L.*112\/64\/30/s);

  // 4. /leaderboard (multi-page with pagination buttons + caller standing)
  const rows = Array.from({ length: 15 }, (_, idx) => ({
    id: String(idx + 1),
    level: 10 - Math.floor(idx / 3),
    totalXp: 5000 - idx * 100,
  }));
  const lbPayload = buildLeaderboardPayload(rows, '14', 1);
  const lbInfo = assertStrictV2Payload(lbPayload, { label: 'leaderboard-page-1' });
  assert.match(lbInfo.text, /#1\*\* <@1>.*You · #14/s);
  assert.deepEqual(
    lbInfo.interactive.map((b) => b.custom_id),
    [
      `${LEADERBOARD_BUTTON_PREFIX}:first:1`,
      `${LEADERBOARD_BUTTON_PREFIX}:prev:1`,
      `${LEADERBOARD_BUTTON_PREFIX}:page:1`,
      `${LEADERBOARD_BUTTON_PREFIX}:next:2`,
      `${LEADERBOARD_BUTTON_PREFIX}:last:2`,
    ],
  );

  // 5. /botstatus (owner ephemeral V2 telemetry + non-owner denial)
  process.env.OWNER_IDS = '999999999999999999';
  try {
    const fakeClient = {
      user: { tag: "Yuri's Chamber#0001" },
      ws: { ping: 42 },
      guilds: { cache: new Collection([['g1', {}]]) },
      commands: new Collection([['help', {}], ['botstatus', {}]]),
      db: { getStatus: () => ({ connectionType: 'mongodb', isAvailable: true, isDegraded: false }) },
      music: { getSummary: () => ({ configured: true, connectedCount: 2, totalCount: 2, activePlayers: 1 }) },
    };

    let ownerReply;
    await botstatusCommand.execute({
      user: { id: '999999999999999999' },
      client: fakeClient,
      reply: async (p) => { ownerReply = p; return p; },
    });
    const statusInfo = assertStrictV2Payload(ownerReply, { ephemeral: true, label: 'botstatus-owner' });
    assert.match(statusInfo.text, /Connected \(MongoDB\)/);
    assert.match(statusInfo.text, /2\/2 online \(1 players\)/);
    assert.match(statusInfo.text, /Commands:\*\* 2/);

    let nonOwnerReply;
    await botstatusCommand.execute({
      user: { id: '111111111111111111' },
      client: fakeClient,
      reply: async (p) => { nonOwnerReply = p; return p; },
    });
    assert.equal(nonOwnerReply.flags, MessageFlags.Ephemeral);
    assert.match(nonOwnerReply.content, /Owner only/);
  } finally {
    delete process.env.OWNER_IDS;
  }

  // 6. /help (initial menu, category menu, all commands paginated)
  const helpClient = {
    user: { username: 'Yuri', displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/abc.png' },
  };
  await loadCommands(helpClient);
  assert.equal(helpClient.commands.size, 69);
  helpClient.application = {
    commands: { fetch: async () => [...helpClient.commands.keys()].map((name) => ({ name, id: '123456789012345678' })) },
  };

  const initialHelp = await createInitialHelpMenu(helpClient);
  const initialHelpInfo = assertStrictV2Payload(initialHelp, { label: 'help-initial' });
  assert.ok(initialHelpInfo.interactive.some((c) => c.custom_id === 'help-bug-report'));
  assert.ok(initialHelpInfo.interactive.some((c) => c.custom_id === 'help-category-select'));

  const musicCategory = await createCategoryCommandsMenu('Music', helpClient, { edit: true });
  const musicCatInfo = assertStrictV2Payload(musicCategory, { edit: true, label: 'help-category-music' });
  assert.ok(musicCatInfo.interactive.some((c) => c.custom_id === 'help-back-to-main'));

  const allCmds = await createAllCommandsMenu(1, helpClient, { edit: true });
  const allCmdsInfo = assertStrictV2Payload(allCmds, { edit: true, label: 'help-all-page-1' });
  assert.deepEqual(getPaginationInfo(allCmds.components), { currentPage: 1, totalPages: allCmds.totalPages });
  for (const id of ['help-page_first', 'help-page_prev', 'help-page_page', 'help-page_next', 'help-page_last', 'help-back-to-main']) {
    assert.ok(allCmdsInfo.interactive.some((c) => c.custom_id === id), `Missing help customId: ${id}`);
  }

  // 7. /verify posted panel
  const verifyCfg = getDefaultVerifyConfig();
  const verifyPanel = buildVerifyPanelPayload(verifyCfg);
  const verifyInfo = assertStrictV2Payload(verifyPanel, { label: 'verify-panel' });
  const ageSelect = verifyInfo.interactive.find((c) => c.custom_id === 'verify_age');
  assert.ok(ageSelect, 'verify_age select menu must exist inside V2 container');
  assert.equal(ageSelect.options.length, verifyCfg.ages.length);
});

test('Sprint 4C | Music ControlPanelTracker falls back cleanly to a new V2 message if editing a legacy pre-V2 panel fails', async () => {
  const deleted = [];
  const sent = [];
  const legacyMessage = {
    id: 'legacy-msg-1',
    embeds: [{}],
    edit: mock.fn(async () => {
      const err = new Error('Cannot send components with IS_COMPONENTS_V2 on a legacy message');
      err.code = 50035;
      throw err;
    }),
    delete: mock.fn(async () => { deleted.push('legacy-msg-1'); }),
  };

  const fakeChannel = {
    messages: { fetch: async (id) => (id === 'legacy-msg-1' ? legacyMessage : null) },
    send: mock.fn(async (payload) => {
      sent.push(payload);
      return { id: 'v2-msg-2' };
    }),
  };

  const client = { channels: { cache: new Map([['tc1', fakeChannel]]) } };
  const tracker = new ControlPanelTracker();
  tracker.set('g1', 'tc1', 'legacy-msg-1');

  const player = {
    guildId: 'g1',
    textChannelId: 'tc1',
    volume: 60,
    repeatMode: 'off',
    paused: false,
    position: 10_000,
    queue: {
      current: { info: { title: 'Test Song', author: 'Artist', duration: 120_000 }, requester: { id: '5' } },
      tracks: [],
    },
  };

  const ok = await tracker.refresh(client, player);
  assert.equal(ok, true);
  assert.equal(legacyMessage.edit.mock.calls[0].arguments[0].content, null);
  assert.deepEqual(legacyMessage.edit.mock.calls[0].arguments[0].embeds, []);
  assert.deepEqual(deleted, ['legacy-msg-1']);
  assert.equal(sent.length, 1);
  assertStrictV2Payload(sent[0], { edit: false, label: 'music-legacy-fallback' });
  assert.deepEqual(tracker.get('g1'), { channelId: 'tc1', messageId: 'v2-msg-2' });
});

test('Sprint 4C | interactions.js + interactionCreate.js route Music, LFG, Help, Leaderboard, and Verify V2 interactions cleanly', async () => {
  const db = new MemoryStorage();
  const me = { id: 'bot', permissions: new PermissionsBitField([P.Administrator]), roles: { highest: { position: 10 } } };
  const verifiedRole = { id: 'role-verified', name: 'Verified', position: 1, managed: false };
  const ageRole = { id: 'role-age', name: '18-23', position: 2, managed: false };
  const genderRole = { id: 'role-gender', name: 'Male', position: 3, managed: false };
  const rankRole = { id: 'role-rank', name: 'Gold', position: 4, managed: false };

  const memberRoles = new Collection();
  const guild = {
    id: 'guild-1',
    members: {
      me,
      fetch: async () => ({ id: 'user-1', roles: { cache: memberRoles } }),
    },
    roles: {
      cache: new Collection([
        [verifiedRole.id, verifiedRole],
        [ageRole.id, ageRole],
        [genderRole.id, genderRole],
        [rankRole.id, rankRole],
      ]),
    },
    channels: { cache: new Collection() },
  };

  const member = {
    id: 'user-1',
    guild,
    user: { id: 'user-1', tag: 'Tester#0001' },
    voice: { channelId: 'vc-1', channel: { id: 'vc-1', members: { filter: () => ({ size: 1 }) } } },
    roles: {
      cache: memberRoles,
      add: async (role) => {
        const r = typeof role === 'string' ? guild.roles.cache.get(role) : role;
        if (r) memberRoles.set(r.id, r);
      },
      remove: async (roles) => {
        for (const r of roles.values?.() ?? [roles]) memberRoles.delete(r.id ?? r);
      },
    },
    permissions: new PermissionsBitField([P.ManageGuild]),
  };

  const client = {
    user: { id: 'bot', username: 'Yuri', tag: 'Yuri#0001', displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/a.png' },
    db,
    buttons: new Map(),
    selectMenus: new Map(),
    modals: new Map(),
    cooldowns: new Map(),
    guilds: { cache: new Collection([[guild.id, guild]]) },
  };
  await loadCommands(client);
  await loadInteractions(client);

  // Check all expected handlers loaded
  for (const id of Object.values(MUSIC_BUTTON_IDS)) assert.ok(client.buttons.has(id), `Missing ${id}`);
  assert.ok(client.buttons.has('lfg'));
  assert.ok(client.buttons.has('leaderboard'));
  for (const id of ['help-back-to-main', 'help-bug-report', 'help-page_first', 'help-page_prev', 'help-page_next', 'help-page_last']) {
    assert.ok(client.buttons.has(id), `Missing ${id}`);
  }
  assert.ok(client.selectMenus.has('help-category-select'));
  for (const id of ['verify_age', 'verify_gender', 'verify_rank']) {
    assert.ok(client.selectMenus.has(id), `Missing ${id}`);
  }
  assert.ok(client.buttons.has('verify_confirm'));

  const makeDispatchInteraction = ({ type, customId, values = [], message = null, userId = 'user-1' }) => {
    const calls = [];
    return {
      client,
      guild,
      guildId: guild.id,
      channelId: 'ch-1',
      id: 'int-' + Math.random().toString(36).slice(2),
      createdTimestamp: Date.now(),
      user: { id: userId, tag: 'Tester#0001' },
      member: { ...member, id: userId },
      memberPermissions: member.permissions,
      customId,
      values,
      message,
      calls,
      isAutocomplete: () => false,
      isChatInputCommand: () => false,
      isButton: () => type === 'button',
      isStringSelectMenu: () => type === 'select',
      isModalSubmit: () => false,
      async deferReply(p) { calls.push(['deferReply', p]); this.deferred = true; },
      async deferUpdate() { calls.push(['deferUpdate']); this.deferred = true; },
      async reply(p) { calls.push(['reply', p]); this.replied = true; return p; },
      async editReply(p) { calls.push(['editReply', p]); this.replied = true; return p; },
      async update(p) { calls.push(['update', p]); this.replied = true; return p; },
      async followUp(p) { calls.push(['followUp', p]); return p; },
    };
  };

  // A. Music queue button via interactionCreate -> ephemeral V2 card
  const activePlayer = {
    voiceChannelId: 'vc-1',
    repeatMode: 'off',
    queue: { current: { info: { title: 'Song A', duration: 120_000 } }, tracks: [] },
  };
  client.music = {
    configured: true,
    useable: true,
    getPlayer: () => activePlayer,
  };
  const musicBtn = makeDispatchInteraction({ type: 'button', customId: MUSIC_BUTTON_IDS.QUEUE });
  await interactionCreate.execute(musicBtn, client);
  assertStrictV2Payload(musicBtn.calls[0][1], { ephemeral: true, label: 'routed-music-queue' });

  // B. LFG create -> join -> close via interactionCreate
  let createdCard;
  await lfgCommand.execute({
    client,
    id: 'lfg-route-1',
    guildId: guild.id,
    channelId: 'ch-1',
    user: { id: 'user-1' },
    options: {
      getString: (k) => ({ mode: 'Competitive', min_rank: 'Gold', max_rank: 'Platinum', region: 'SG', note: 'Chill' })[k],
      getInteger: () => 2,
    },
    reply: async (p) => { createdCard = p; return { resource: { message: { id: 'msg-lfg-1' } } }; },
  });
  assertStrictV2Payload(createdCard, { label: 'routed-lfg-create' });

  const lfgJoin = makeDispatchInteraction({
    type: 'button',
    customId: 'lfg:join:lfg-route-1',
    userId: 'user-2',
    message: { id: 'msg-lfg-1' },
  });
  await interactionCreate.execute(lfgJoin, client);
  assertStrictV2Payload(lfgJoin.calls[0][1], { edit: true, label: 'routed-lfg-join' });
  const close = makeDispatchInteraction({ type: 'button', customId: 'lfg:close:lfg-route-1', message: { id: 'msg-lfg-1' } });
  await interactionCreate.execute(close, client);
  assert.equal(close.calls[0][0], 'update');
  assert.deepEqual(assertStrictV2Payload(close.calls[0][1], { edit: true }).interactive, []);

  // C. Leaderboard pagination button via interactionCreate
  for (let idx = 1; idx <= 12; idx++) {
    await db.set(getUserLevelKey(guild.id, `u${idx}`), { level: 3, totalXp: 1000 + idx });
  }
  const lbNext = makeDispatchInteraction({ type: 'button', customId: 'leaderboard:next:2' });
  await interactionCreate.execute(lbNext, client);
  assert.deepEqual(lbNext.calls.map(([method]) => method), ['deferUpdate', 'editReply']);
  const lbNextInfo = assertStrictV2Payload(lbNext.calls[1][1], { edit: true, label: 'routed-leaderboard-next' });
  assert.match(lbNextInfo.text, /XP Leaderboard · 2\/2/);
  const click = async (id, message) => {
    const i = makeDispatchInteraction({ type: 'button', customId: 'leaderboard:' + id, message });
    await interactionCreate.execute(i, client);
    return i.calls;
  };
  const last = lbNext.calls[1][1];
  for (const id of ['next:2', 'page:2', 'last:2', 'prev:9']) {
    assert.deepEqual(await click(id, last), [['deferUpdate']]);
  }
  for (const id of ['first:1', 'prev:1']) {
    const first = (await click(id, last))[1][1];
    assert.match(extractV2Text(first), /1\/2/);
    assert.match(extractV2Text((await click('last:2', first))[1][1]), /2\/2/);
  }
  const originalDb = client.db;
  client.db = { list: async () => { throw new Error('offline'); } };
  const failed = await click('first:1', last);
  client.db = originalDb;
  assert.deepEqual(failed.map(([method]) => method), ['deferUpdate', 'followUp']);
  assert.equal(failed[1][1].flags, MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);

  // D. Help select menu -> pagination next -> back -> bug report via interactionCreate
  const helpSelect = makeDispatchInteraction({
    type: 'select',
    customId: 'help-category-select',
    values: ['help-all-commands'],
  });
  await interactionCreate.execute(helpSelect, client);
  const page1Payload = helpSelect.calls[1][1];
  assertStrictV2Payload(page1Payload, { edit: true, label: 'routed-help-all-p1' });

  const helpNext = makeDispatchInteraction({
    type: 'button',
    customId: 'help-page_next',
    message: { components: page1Payload.components },
  });
  await interactionCreate.execute(helpNext, client);
  const page2Info = assertStrictV2Payload(helpNext.calls[1][1], { edit: true, label: 'routed-help-all-p2' });
  assert.match(page2Info.text, /Page 2 of/);

  const helpBack = makeDispatchInteraction({ type: 'button', customId: 'help-back-to-main' });
  await interactionCreate.execute(helpBack, client);
  assertStrictV2Payload(helpBack.calls[1][1], { edit: true, label: 'routed-help-back' });

  const helpBug = makeDispatchInteraction({ type: 'button', customId: 'help-bug-report' });
  await interactionCreate.execute(helpBug, client);
  assertStrictV2Payload(helpBug.calls[0][1], { ephemeral: true, label: 'routed-help-bug' });

  // E. Verify post -> verify_age -> verify_gender -> verify_rank -> verify_confirm via interactionCreate
  let postedVerifyPanel;
  const verifyChannel = {
    id: 'ch-verify',
    send: async (p) => { postedVerifyPanel = p; return { id: 'msg-verify-1' }; },
  };
  await verifyCommand.execute({
    client,
    guild,
    guildId: guild.id,
    user: { id: 'admin-1', tag: 'Admin#0001' },
    memberPermissions: new PermissionsBitField([P.Administrator]),
    options: { getSubcommand: () => 'post', getChannel: () => verifyChannel },
    reply: async (p) => p,
  });
  assertStrictV2Payload(postedVerifyPanel, { label: 'routed-verify-panel' });
  const staleAge = makeDispatchInteraction({
    type: 'select', customId: 'verify_age', values: ['removed'], message: postedVerifyPanel,
  });
  await interactionCreate.execute(staleAge, client);
  assert.deepEqual(staleAge.calls.map(([method]) => method), ['reply']);
  assert.equal(staleAge.calls[0][1].flags, MessageFlags.Ephemeral);

  const stepAge = makeDispatchInteraction({ type: 'select', customId: 'verify_age', values: ['age_18_23'] });
  await interactionCreate.execute(stepAge, client);
  assert.equal(stepAge.calls[0][1].flags, MessageFlags.Ephemeral);

  const stepGender = makeDispatchInteraction({ type: 'select', customId: 'verify_gender', values: ['gender_male'] });
  await interactionCreate.execute(stepGender, client);
  assert.equal(stepGender.calls[0][0], 'update');

  const stepRank = makeDispatchInteraction({ type: 'select', customId: 'verify_rank', values: ['rank_gold'] });
  await interactionCreate.execute(stepRank, client);
  assert.equal(stepRank.calls[0][0], 'update');

  const stepConfirm = makeDispatchInteraction({ type: 'button', customId: 'verify_confirm' });
  await interactionCreate.execute(stepConfirm, client);
  assert.ok(memberRoles.has(verifiedRole.id));
  assert.ok(memberRoles.has(ageRole.id));
  assert.ok(memberRoles.has(genderRole.id));
  assert.ok(memberRoles.has(rankRole.id));

  // F. /valostats end-to-end via valostatsCommand with mock API
  client.valorantApi = createValorantApi({
    key: 'mock',
    fetchImpl: async (url) => {
      if (url.includes('/account/')) return Response.json({ data: { name: 'Yuri', tag: 'PH', puuid: 'puuid-1', account_level: 88 } });
      if (url.includes('/stored-matches/')) return Response.json({ data: [] });
      return Response.json({ data: { current: { tier: { name: 'Ascendant 1' }, rr: 64 }, peak: { tier: { name: 'Immortal 1' } } } });
    },
  });
  const valoInteraction = {
    client,
    guild,
    guildId: guild.id,
    user: { id: 'user-1' },
    options: { getString: (k) => ({ riot_id: 'Yuri#PH', region: 'ap', platform: 'pc' })[k] ?? null },
    async deferReply(p) { this.deferred = true; this.deferFlags = p?.flags; },
    async editReply(p) { return p; },
  };
  const valoResult = await valostatsCommand.execute(valoInteraction);
  assert.equal(valoInteraction.deferFlags, MessageFlags.Ephemeral);
  const valoResInfo = assertStrictV2Payload(valoResult, { edit: true, label: 'routed-valostats' });
  assert.match(valoResInfo.text, /Ascendant 1.*64 RR.*Immortal 1/s);
});

test('V2 sections reject non-text children and invalid accessories', () => {
  const image = thumbnail('https://example.test/a.png', 'x'.repeat(180));
  const fallback = section([], image).toJSON();
  assert.equal(fallback.components.length, 1);
  assert.equal(fallback.components[0].type, ComponentType.TextDisplay);
  assert.equal(fallback.accessory.description.length, 100);
  assert.equal(section(['a', 'b', 'c', 'd'], image).toJSON().components.length, 3);
  assert.ok(Array.isArray(section('text', 'invalid')));
  const node = { type: ComponentType.Section, components: [textDisplay('test').toJSON()] };
  for (const accessory of [null, { type: ComponentType.Separator }]) {
    assert.throws(() => validateV2Components([{ ...node, accessory }]), /accessory/);
  }
  node.accessory = { type: ComponentType.Thumbnail, media: { url: 'https://test.example/a' } };
  node.components = [{ type: ComponentType.Separator }];
  assert.throws(() => validateV2Components([node]), /TextDisplay/);
});

test('Only visibility is deferred and help closes with a pure V2 edit after five minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const edits = [];
  const i = {
    id: 'help', user: { id: 'caller' },
    async deferReply(options) { this.deferred = true; this.options = options; },
    async editReply(payload) { edits.push(payload); this.replied = true; },
  };
  await InteractionHelper.universalReply(i, buildV2Payload(createContainer({ components: ['test'] }), { ephemeral: true }));
  assert.deepEqual(i.options, { flags: MessageFlags.Ephemeral });
  assertStrictV2Payload(edits.shift(), { edit: true });
  i.deferred = i.replied = false;
  await InteractionHelper.universalReply(i, {
    components: [createContainer({ components: ['flags'] })], flags: ['Ephemeral', 'IsComponentsV2'],
  });
  assert.deepEqual(i.options, { flags: MessageFlags.Ephemeral });
  assertStrictV2Payload(edits.shift(), { edit: true });
  i.deferred = i.replied = false;
  await helpCommand.execute(i, null, {});
  assert.deepEqual(i.options, { flags: MessageFlags.Ephemeral });
  t.mock.timers.tick(300000);
  assert.equal(edits.length, 2);
  for (const payload of edits) assertStrictV2Payload(payload, { edit: true });
  assert.match(extractV2Text(edits[1]), /Help Menu Closed/);
  i.editReply = mock.fn(async () => { throw Object.assign(new Error('expired'), { code: 10062 }); });
  await helpCommand.execute(i, null, {});
  t.mock.timers.tick(300000);
  assert.equal(i.editReply.mock.callCount(), 1);
});

test('Music stop waits for pending refresh and retains the panel after a transient fetch failure', async () => {
  const completed = [];
  let finish;
  const message = {
    flags: MessageFlags.IsComponentsV2,
    async edit(payload) {
      const disabled = extractV2InteractiveComponents(payload).every(button => button.disabled);
      if (!disabled) await new Promise(resolve => { finish = resolve; });
      completed.push(disabled);
    },
  };
  const fetch = mock.fn(async () => message);
  fetch.mock.mockImplementationOnce(async () => { throw new Error('temporary failure'); });
  const client = { channels: { cache: new Map([['tc', { messages: { fetch } }]]) } };
  const tracker = new ControlPanelTracker();
  tracker.set('g', 'tc', 'msg');
  const player = { guildId: 'g', queue: {} };
  assert.equal(await tracker.refresh(client, player), false);
  const refresh = tracker.refresh(client, player);
  await new Promise(resolve => setImmediate(resolve));
  const stop = tracker.retirePanel(client, 'g', { disableOnly: true });
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await Promise.all([refresh, stop]);
  assert.deepEqual(completed, [false, true]);
  assert.equal(tracker.get('g')?.channelId, 'tc');
  assert.equal(tracker.get('g')?.messageId, 'msg');
  assert.equal(tracker.get('g')?.idle, true);
});

test('Music refresh and stop only edit components and never replace a V2 message on 50035', async () => {
  const message = { flags: MessageFlags.IsComponentsV2, edit: mock.fn(async () => {}), delete: mock.fn() };
  const channel = { messages: { fetch: async () => message }, send: mock.fn() };
  const client = { channels: { cache: new Map([['tc', channel]]) } };
  const tracker = new ControlPanelTracker();
  tracker.set('g', 'tc', 'msg');
  const player = { guildId: 'g', queue: {} };
  assert.equal(await tracker.refresh(client, player), true);
  message.edit.mock.mockImplementationOnce(async () => { throw Object.assign(new Error('invalid'), { code: 50035 }); });
  assert.equal(await tracker.refresh(client, player), false);
  await tracker.retirePanel(client, 'g', { disableOnly: true });
  assert.equal(message.delete.mock.callCount(), 0);
  assert.equal(channel.send.mock.callCount(), 0);
  assert.equal(message.edit.mock.callCount(), 3);
  for (const call of message.edit.mock.calls) assertStrictV2Payload(call.arguments[0], { edit: true });
  assert.ok(extractV2InteractiveComponents(message.edit.mock.calls[2].arguments[0]).every(b => b.disabled));
});
