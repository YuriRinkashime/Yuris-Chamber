import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits as P,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { isOwner } from '../config/bot.js';
import { VALO_REGIONS } from '../config/env.js';
import { RANKS } from '../config/valorant.js';
import {
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
} from '../utils/componentsV2.js';
import {
  getRankAutoSyncConfigKey,
  getRankLinkKey,
  getRankLinkPrefix,
  getRankSyncKey,
} from '../utils/database/keys.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { getValorantApi, summarizeStoredMatches, ValorantError } from './valorantApi.js';

export const RANK_SYNC_COOLDOWN_MS = 15 * 60_000;
export const RANK_AUTOSYNC_BATCH_LIMIT = 4;
export const RANK_AUTOSYNC_STALE_MS = 6 * 60 * 60 * 1000;

export const RANKLINK_BUTTON_IDS = Object.freeze({
  OPEN_MODAL: 'ranklink:open_modal',
  SYNC_NOW: 'ranklink:sync_now',
  MY_STATS: 'ranklink:my_stats',
});

export const RANKLINK_MODAL_ID = 'ranklink:modal';

const RIOT_ID_PATTERN = /^([\p{L}\p{M}\p{N} ]{1,25})#([\p{L}\p{N}]{1,10})$/u;
const activeAutoSyncClients = new WeakSet();

export function riotOptions(builder, required) {
  const choices = values => values.map(value => ({ name: value.toUpperCase(), value }));
  return builder.addStringOption(o => o.setName('riot_id').setDescription('Name#Tag')
    .setRequired(required).setMaxLength(40))
    .addStringOption(o => o.setName('region').setDescription('Matchmaking region').addChoices(...choices(VALO_REGIONS)))
    .addStringOption(o => o.setName('platform').setDescription('Platform').addChoices(...choices(['pc', 'console'])));
}

export function hasRankLinkAdminAccess(interaction) {
  const userId = interaction?.user?.id;
  if (isOwner(userId)) return true;
  if (interaction?.guild?.ownerId && interaction.guild.ownerId === userId) return true;
  const memberPerms = interaction?.member?.permissions;
  const interactionPerms = interaction?.memberPermissions;
  return Boolean(
    memberPerms?.has?.(P.Administrator)
    || memberPerms?.has?.(P.ManageGuild)
    || interactionPerms?.has?.(P.Administrator)
    || interactionPerms?.has?.(P.ManageGuild),
  );
}

export function buildRankHubPayload({ edit = false } = {}) {
  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(RANKLINK_BUTTON_IDS.OPEN_MODAL)
      .setLabel('Link / Update Riot ID')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(RANKLINK_BUTTON_IDS.SYNC_NOW)
      .setLabel('Sync Rank Now')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(RANKLINK_BUTTON_IDS.MY_STATS)
      .setLabel('My Stats')
      .setStyle(ButtonStyle.Secondary),
  );

  const container = createContainer({
    accentColor: 'valorant',
    components: [
      textDisplay(
        [
          '### 🎯 VALORANT Rank Hub',
          'Link your Riot ID once to keep your server rank role synced automatically, refresh on demand, or view your private stats card.',
        ].join('\n'),
        500,
      ),
      separator(),
      textDisplay(
        [
          '• **Link / Update Riot ID** — Save your `Name#Tag` and sync your rank role in one step.',
          '• **Sync Rank Now** — Refresh your Discord rank role manually (15-min cooldown).',
          '• **My Stats** — View your private rank, RR, and last 5 matches.',
        ].join('\n'),
        600,
      ),
      separator(),
      buttons,
      textDisplay('-# All buttons respond privately · Auto-sync keeps linked ranks up to date', 160),
    ],
  });

  return buildV2Payload(container, {
    edit,
    allowedMentions: { parse: [] },
  });
}

export function buildRankLinkModal() {
  const riotInput = new TextInputBuilder()
    .setCustomId('riot_id')
    .setLabel('Riot ID (Name#Tag)')
    .setPlaceholder('e.g. TenZ#00005')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(40);

  const regionInput = new TextInputBuilder()
    .setCustomId('region')
    .setLabel('Region (optional, default: ap)')
    .setPlaceholder('ap, na, eu, kr, br, latam')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(10);

  return new ModalBuilder()
    .setCustomId(RANKLINK_MODAL_ID)
    .setTitle('Link / Update Riot ID')
    .addComponents(
      new ActionRowBuilder().addComponents(riotInput),
      new ActionRowBuilder().addComponents(regionInput),
    );
}

export async function postRankHubPanel(interaction) {
  if (!interaction.deferred) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  if (!interaction.guildId) {
    return interaction.editReply({ content: 'Use this command inside a server.' });
  }
  if (!hasRankLinkAdminAccess(interaction)) {
    return interaction.editReply({
      content: 'You need **Manage Server** or **Administrator** permission to post the Rank Hub panel.',
    });
  }

  const targetChannel = interaction.options?.getChannel?.('channel') ?? interaction.channel;
  if (!targetChannel || typeof targetChannel.send !== 'function') {
    return interaction.editReply({ content: 'Select a valid text channel to post the Rank Hub panel.' });
  }

  const me = interaction.guild?.members?.me;
  if (me && typeof targetChannel.permissionsFor === 'function') {
    const perms = targetChannel.permissionsFor(me);
    if (perms && (!perms.has(P.ViewChannel) || !perms.has(P.SendMessages))) {
      return interaction.editReply({
        content: `I need **View Channel** and **Send Messages** permissions in <#${targetChannel.id}>.`,
      });
    }
  }

  await targetChannel.send(buildRankHubPayload());
  return interaction.editReply({
    content: `✅ Posted the **Rank Hub** panel in <#${targetChannel.id}>.`,
    allowedMentions: { parse: [] },
  });
}

export async function getGuildAutoSyncEnabled(client, guildId) {
  if (!client?.db || typeof client.db.get !== 'function') {
    throw new Error('Database unavailable for rank auto-sync config read');
  }
  const saved = await client.db.get(getRankAutoSyncConfigKey(guildId));
  if (!saved || typeof saved !== 'object') return true;
  return saved.enabled !== false;
}

export async function setGuildAutoSyncEnabled(client, guildId, enabled, updatedBy = null) {
  const key = getRankAutoSyncConfigKey(guildId);
  const next = { enabled: Boolean(enabled), updatedAt: Date.now(), updatedBy };
  await client.db.set(key, next);
  return next;
}

export async function configureRankAutoSync(interaction) {
  if (!interaction.deferred) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  if (!interaction.guildId) {
    return interaction.editReply({ content: 'Use this command inside a server.' });
  }
  if (!hasRankLinkAdminAccess(interaction)) {
    return interaction.editReply({
      content: 'You need **Manage Server** or **Administrator** permission to configure rank auto-sync.',
    });
  }

  const enabled = interaction.options.getBoolean('enabled', true);
  await setGuildAutoSyncEnabled(interaction.client, interaction.guildId, enabled, interaction.user?.id);
  const api = interaction.client.valorantApi ?? getValorantApi();
  const keyHint = !api.configured && enabled
    ? '\nNote: `HENRIK_API_KEY` is currently unset, so background auto-sync will stay idle until configured.'
    : '';

  return interaction.editReply({
    content: enabled
      ? `✅ Scheduled background rank auto-sync is **enabled** for this server.${keyHint}`
      : '✅ Scheduled background rank auto-sync is **disabled** for this server.',
    allowedMentions: { parse: [] },
  });
}

export async function linkAndSyncFromModal(interaction) {
  if (!interaction.deferred) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  if (!interaction.guildId) {
    return interaction.editReply({ content: 'Use this inside a server.' });
  }

  const api = interaction.client.valorantApi ?? getValorantApi();
  const db = interaction.client.db;
  const key = getRankLinkKey(interaction.guildId, interaction.user.id);

  const rawRiotId = interaction.fields.getTextInputValue('riot_id')?.trim() ?? '';
  const rawRegion = interaction.fields.getTextInputValue('region')?.trim().toLowerCase() ?? '';

  if (!api.configured) {
    return interaction.editReply({
      content: 'Live VALORANT stats are unavailable. Ask an admin to configure HENRIK_API_KEY.',
    });
  }

  const match = rawRiotId.match(RIOT_ID_PATTERN);
  if (!match) {
    return interaction.editReply({ content: 'Enter a Riot ID in Name#Tag format.' });
  }

  if (rawRegion && !VALO_REGIONS.includes(rawRegion)) {
    return interaction.editReply({
      content: `Invalid region \`${rawRegion}\`. Choose one of: ${VALO_REGIONS.join(', ')}.`,
    });
  }

  const run = async () => {
    const existing = await db.get(key);
    const profile = {
      name: match[1].trim(),
      tag: match[2],
      region: rawRegion || existing?.region || api.region || 'ap',
      platform: existing?.platform || 'pc',
    };

    const account = await api.account(profile, true);
    if (!account?.puuid) {
      return 'Could not verify this Riot ID. Double-check your Name#Tag and try again.';
    }
    profile.puuid = account.puuid;

    const mmr = await api.mmr(profile, true);
    const rank = mmr.current?.tier?.name;
    if (typeof rank !== 'string' || !rank || (mmr.puuid && mmr.puuid !== profile.puuid)) {
      return 'No matching rank data is available.';
    }

    const now = Date.now();
    const syncOutcome = await applyRankRoles(interaction, rank);
    if (syncOutcome.problem) {
      await db.set(key, { ...profile, lastRank: rank, updatedAt: now });
      return `Linked **${profile.name}#${profile.tag}** · ${rank}, but could not sync your role: ${syncOutcome.problem}`;
    }

    await db.set(getRankSyncKey(interaction.user.id), now + RANK_SYNC_COOLDOWN_MS);
    await db.set(key, {
      ...profile,
      lastRank: rank,
      updatedAt: now,
      lastSyncedAt: now,
      lastAutoSyncedAt: now,
    });
    return `✅ Linked & synced **${profile.name}#${profile.tag}** · **${rank}**!`;
  };

  try {
    const result = await Mutex.runExclusive(getRankSyncKey(interaction.user.id), run);
    return interaction.editReply({ content: result, allowedMentions: { parse: [] } });
  } catch (error) {
    if (!(error instanceof ValorantError)) throw error;
    return interaction.editReply({ content: error.message, allowedMentions: { parse: [] } });
  }
}

export async function withRiotAccount(i, action, { formatStats: statsFormatter = null } = {}) {
  if (!i.deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
  const api = i.client.valorantApi ?? getValorantApi();
  const db = i.client.db;
  const key = getRankLinkKey(i.guildId, i.user.id);
  const run = async () => {
    if (action === 'unlink') {
      await db.delete(key);
      return 'Riot ID unlinked from this server.';
    }
    if (action !== 'view' && !api.configured) {
      return 'Live VALORANT stats are unavailable. Ask an admin to configure HENRIK_API_KEY.';
    }
    const input = i.options?.getString?.('riot_id')?.trim();
    const saved = input ? null : await db.get(key);
    if (!input && !saved) return 'Use /ranklink link first or provide a Riot ID (Name#Tag).';
    if (action === 'view') {
      return `Linked **${saved.name}#${saved.tag}** · ${saved.region} / ${saved.platform} · ${saved.lastRank ?? 'No rank yet'}`;
    }
    const match = input?.match(RIOT_ID_PATTERN);
    if (input && !match) return 'Enter a Riot ID in Name#Tag format.';
    const profile = {
      name: match ? match[1].trim() : saved.name,
      tag: match ? match[2] : saved.tag,
      region: i.options?.getString?.('region') ?? saved?.region ?? api.region,
      platform: i.options?.getString?.('platform') ?? saved?.platform ?? 'pc',
    };
    const sync = action === 'sync';
    const cooldown = getRankSyncKey(i.user.id);
    if (sync) {
      const until = await db.get(cooldown);
      if (typeof until === 'number' && until > Date.now()) {
        return `Rank sync is on cooldown. Try again <t:${Math.ceil(until / 1000)}:R>.`;
      }
    }
    const account = await api.account(profile, sync);
    if (!account.puuid || (saved && saved.puuid !== account.puuid)) {
      return 'This Riot ID no longer matches the linked account. Please link it again.';
    }
    profile.puuid = account.puuid;
    const mmr = await api.mmr(profile, sync);
    const rank = mmr.current?.tier?.name;
    if (typeof rank !== 'string' || !rank || (mmr.puuid && mmr.puuid !== profile.puuid)) {
      return 'No matching rank data is available.';
    }
    if (action === 'stats') return formatStats(api, profile, account, mmr, statsFormatter);
    const now = Date.now();
    if (sync) {
      const problem = await syncRoles(i, rank);
      if (problem) return problem;
      await db.set(cooldown, now + RANK_SYNC_COOLDOWN_MS);
    }
    const record = sync
      ? { ...profile, lastRank: rank, updatedAt: now, lastSyncedAt: now, lastAutoSyncedAt: now }
      : { ...profile, lastRank: rank, updatedAt: now };
    await db.set(key, record);
    return `${sync ? 'Synced' : 'Linked'} **${profile.name}#${profile.tag}** · ${rank}${sync ? '' : '. Use /ranklink sync to update your role.'}`;
  };

  try {
    const result = action === 'stats' ? await run() : await Mutex.runExclusive(getRankSyncKey(i.user.id), run);
    if (typeof result === 'string') {
      return i.editReply({ content: result, allowedMentions: { parse: [] } });
    }
    return i.editReply(result);
  } catch (error) {
    if (!(error instanceof ValorantError)) throw error;
    return i.editReply({ content: error.message });
  }
}

export function canManageRank(me, role) {
  return role && !role.managed && role.position < me.roles.highest.position &&
    !role.permissions?.any([P.Administrator, P.ManageRoles, P.ManageGuild, P.ManageChannels,
      P.ModerateMembers, P.BanMembers, P.KickMembers, P.ManageMessages, P.ManageWebhooks]);
}

async function applyRankRoles({ guild, member }, rank) {
  const name = RANKS.find(r => r === rank.replace(/ [123]$/, ''));
  const targets = [...guild.roles.cache.values()].filter(r => name && r.name === name);
  if (targets.length !== 1) {
    return { ok: false, changed: false, problem: 'No unique matching rank role. Ask an admin to check /setroles.' };
  }
  const [target] = targets;
  const old = [...member.roles.cache.values()].filter(r =>
    r.id !== target.id && (RANKS.includes(r.name) || r.name === "Doesn't Play Valo"));
  const me = guild.members.me;
  if (!me?.permissions.has(P.ManageRoles) || ![target, ...old].every(role => canManageRank(me, role))) {
    return {
      ok: false,
      changed: false,
      problem: 'Check Manage Roles, bot role hierarchy and rank role permissions before syncing.',
    };
  }
  let changed = false;
  if (!member.roles.cache.has(target.id)) {
    await member.roles.add(target.id);
    changed = true;
  }
  for (const role of old) {
    await member.roles.remove(role.id);
    changed = true;
  }
  return { ok: true, changed, targetRoleName: target.name, problem: null };
}

async function syncRoles(context, rank) {
  const outcome = await applyRankRoles(context, rank);
  return outcome.problem || undefined;
}

function isRateLimitError(error) {
  if (!error) return false;
  if (error.rateLimited === true || Number(error.status) === 429) return true;
  return /rate limit/i.test(String(error.message || ''));
}

export async function runRankAutoSync(client, { now = Date.now() } = {}) {
  const summary = {
    skipped: false,
    reason: null,
    processed: 0,
    updated: 0,
    cleaned: 0,
    rateLimited: false,
  };

  if (!client || typeof client !== 'object') {
    return { ...summary, skipped: true, reason: 'no_client' };
  }

  if (activeAutoSyncClients.has(client)) {
    return { ...summary, skipped: true, reason: 'overlap' };
  }

  const hasInjectedApi = Boolean(client.valorantApi);
  if (!hasInjectedApi && !process.env.HENRIK_API_KEY?.trim()) {
    return { ...summary, skipped: true, reason: 'unconfigured' };
  }
  const api = client.valorantApi ?? getValorantApi();
  if (!api?.configured) {
    return { ...summary, skipped: true, reason: 'unconfigured' };
  }

  if (!client.db || typeof client.db.list !== 'function' || typeof client.db.get !== 'function') {
    return { ...summary, skipped: true, reason: 'no_db' };
  }

  activeAutoSyncClients.add(client);
  try {
    const guilds = [...(client.guilds?.cache?.values?.() ?? [])];
    const candidates = [];

    for (const guild of guilds) {
      let enabled = true;
      try {
        enabled = await getGuildAutoSyncEnabled(client, guild.id);
      } catch (error) {
        logger.debug(`Skipping rank auto-sync for guild ${guild.id} (config read failed): ${error.message}`);
        continue;
      }
      if (!enabled) continue;

      const prefix = getRankLinkPrefix(guild.id);
      let keys = [];
      try {
        keys = await client.db.list(prefix);
      } catch (error) {
        logger.debug(`Skipping rank auto-sync for guild ${guild.id} (list failed): ${error.message}`);
        continue;
      }

      if (!Array.isArray(keys)) continue;

      for (const key of keys) {
        const userId = key.slice(prefix.length);
        if (!userId || userId.includes(':')) continue;

        let record = null;
        try {
          record = await client.db.get(key);
        } catch (error) {
          logger.debug(`Failed to read rank link ${key}: ${error.message}`);
          continue;
        }

        if (!record || !record.name || !record.tag) continue;
        const lastAutoSyncedAt = Math.max(
          Number(record.lastAutoSyncedAt) || 0,
          Number(record.lastSyncedAt) || 0,
        );
        if (lastAutoSyncedAt > 0 && (now - lastAutoSyncedAt) < RANK_AUTOSYNC_STALE_MS) {
          continue;
        }

        candidates.push({ guild, key, userId, record, lastAutoSyncedAt });
      }
    }

    candidates.sort((a, b) => a.lastAutoSyncedAt - b.lastAutoSyncedAt);

    let memberLookups = 0;
    let apiAttempts = 0;
    const MAX_MEMBER_LOOKUPS_PER_TICK = 20;

    for (const candidate of candidates) {
      if (summary.processed >= RANK_AUTOSYNC_BATCH_LIMIT || apiAttempts >= RANK_AUTOSYNC_BATCH_LIMIT) break;
      if (memberLookups >= MAX_MEMBER_LOOKUPS_PER_TICK) break;
      memberLookups += 1;

      const { guild, key, userId, record } = candidate;
      let member = guild.members?.cache?.get?.(userId) ?? null;
      if (!member && typeof guild.members?.fetch === 'function') {
        try {
          member = await guild.members.fetch(userId);
        } catch (error) {
          if (Number(error?.code) === 10007) {
            await client.db.delete(key);
            summary.cleaned += 1;
            logger.info(`Cleaned stale Riot rank link for departed member ${userId} in guild ${guild.id}`);
          } else {
            logger.debug(`Skipping auto-sync for member ${userId} in guild ${guild.id}: ${error?.message}`);
          }
          continue;
        }
      }

      if (!member) continue;

      const profile = {
        name: record.name,
        tag: record.tag,
        region: record.region || api.region || 'ap',
        platform: record.platform || 'pc',
        puuid: record.puuid,
      };

      let mmr;
      apiAttempts += 1;
      try {
        mmr = await api.mmr(profile, true);
      } catch (error) {
        if (isRateLimitError(error)) {
          summary.rateLimited = true;
          logger.warn(`Rank auto-sync paused for this tick due to VALORANT rate limit: ${error.message}`);
          break;
        }
        if (Number(error?.status) === 404) {
          await Mutex.runExclusive(getRankSyncKey(userId), async () => {
            const latest = await client.db.get(key);
            if (!latest || latest.name !== record.name || latest.tag !== record.tag) return;
            await client.db.set(key, { ...latest, lastAutoSyncedAt: now });
          });
        }
        logger.debug(`Rank auto-sync MMR fetch skipped for ${userId} in guild ${guild.id}: ${error.message}`);
        continue;
      }

      summary.processed += 1;

      const rank = mmr?.current?.tier?.name;
      if (typeof rank !== 'string' || !rank || (mmr?.puuid && record.puuid && mmr.puuid !== record.puuid)) {
        await Mutex.runExclusive(getRankSyncKey(userId), async () => {
          const latest = await client.db.get(key);
          if (!latest || latest.name !== record.name || latest.tag !== record.tag) return;
          await client.db.set(key, { ...latest, lastAutoSyncedAt: now });
        });
        continue;
      }

      await Mutex.runExclusive(getRankSyncKey(userId), async () => {
        const latest = await client.db.get(key);
        if (!latest) return;

        let outcome;
        try {
          outcome = await applyRankRoles({ guild, member }, rank);
        } catch (error) {
          if (Number(error?.code) === 10007) {
            await client.db.delete(key);
            summary.cleaned += 1;
            logger.info(`Cleaned stale Riot rank link for departed member ${userId} in guild ${guild.id}`);
          } else {
            logger.debug(`Rank auto-sync role update failed for ${userId} in guild ${guild.id}: ${error?.message}`);
          }
          return;
        }

        if (outcome.ok && outcome.changed) {
          summary.updated += 1;
          logger.info(
            `Rank auto-sync updated ${userId} in guild ${guild.id}: ${latest.lastRank ?? 'Unknown'} -> ${rank}`,
          );
        } else if (outcome.problem) {
          logger.debug(`Rank auto-sync role update skipped for ${userId} in guild ${guild.id}: ${outcome.problem}`);
        }

        await client.db.set(key, {
          ...latest,
          lastRank: rank,
          updatedAt: now,
          lastAutoSyncedAt: now,
        });
      });
    }

    return summary;
  } finally {
    activeAutoSyncClients.delete(client);
  }
}

async function formatStats(api, profile, account, mmr, statsFormatter = null) {
  let matchSummary = summarizeStoredMatches([]);
  try {
    const matches = await api.matches(profile);
    matchSummary = summarizeStoredMatches(matches);
  } catch (error) {
    if (!(error instanceof ValorantError)) throw error;
    matchSummary.error = error.message;
  }

  if (typeof statsFormatter === 'function') {
    return statsFormatter({ profile, account, mmr, matchSummary });
  }

  const rows = [
    `**${profile.name}#${profile.tag}** · ${profile.region} / ${profile.platform} · Level ${account.account_level ?? '—'}`,
    `**${mmr.current.tier.name}** · ${mmr.current.rr ?? '—'} RR · Peak ${mmr.peak?.tier?.name ?? '—'}`,
  ];
  if (matchSummary.error) {
    rows.push(`Recent matches unavailable. ${matchSummary.error}`);
  } else if (matchSummary.results.length) {
    rows.push(
      `Last ${matchSummary.results.length} · ${matchSummary.results.join(' ')} (${matchSummary.wins}W ${matchSummary.losses}L) · K/D/A ${matchSummary.kills}/${matchSummary.deaths}/${matchSummary.assists}`,
    );
    for (const entry of matchSummary.entries) {
      rows.push(`${entry.outcome} · ${entry.map} · ${entry.agent} · ${entry.kills}/${entry.deaths}/${entry.assists}`);
    }
  } else {
    rows.push('No recent matches.');
  }
  return rows.join('\n');
}
