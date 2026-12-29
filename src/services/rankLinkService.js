import { MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { VALO_REGIONS } from '../config/env.js';
import { RANKS } from '../config/valorant.js';
import { getRankLinkKey, getRankSyncKey } from '../utils/database/keys.js';
import { Mutex } from '../utils/mutex.js';
import { getValorantApi, ValorantError } from './valorantApi.js';

export function riotOptions(builder, required) {
  const choices = values => values.map(value => ({ name: value.toUpperCase(), value }));
  return builder.addStringOption(o => o.setName('riot_id').setDescription('Name#Tag')
    .setRequired(required).setMaxLength(40))
    .addStringOption(o => o.setName('region').setDescription('Matchmaking region').addChoices(...choices(VALO_REGIONS)))
    .addStringOption(o => o.setName('platform').setDescription('Platform').addChoices(...choices(['pc', 'console'])));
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
    const input = i.options.getString('riot_id')?.trim();
    const saved = input ? null : await db.get(key);
    if (!input && !saved) return 'Use /ranklink link first or provide a Riot ID (Name#Tag).';
    if (action === 'view') {
      return `Linked **${saved.name}#${saved.tag}** · ${saved.region} / ${saved.platform} · ${saved.lastRank ?? 'No rank yet'}`;
    }
    const match = input?.match(/^([\p{L}\p{M}\p{N} ]{1,25})#([\p{L}\p{N}]{1,10})$/u);
    if (input && !match) return 'Enter a Riot ID in Name#Tag format.';
    const profile = {
      name: match ? match[1].trim() : saved.name,
      tag: match ? match[2] : saved.tag,
      region: i.options.getString('region') ?? saved?.region ?? api.region,
      platform: i.options.getString('platform') ?? saved?.platform ?? 'pc',
    };
    const sync = action === 'sync';
    const cooldown = getRankSyncKey(i.user.id);
    if (sync) {
      const until = await db.get(cooldown);
      if (until > Date.now()) return `Rank sync is on cooldown. Try again <t:${Math.ceil(until / 1000)}:R>.`;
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
    if (sync) {
      const problem = await syncRoles(i, rank);
      if (problem) return problem;
      await db.set(cooldown, Date.now() + 15 * 60_000);
    }
    await db.set(key, { ...profile, lastRank: rank, updatedAt: Date.now() });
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

async function syncRoles({ guild, member }, rank) {
  const name = RANKS.find(r => r === rank.replace(/ [123]$/, ''));
  const targets = [...guild.roles.cache.values()].filter(r => name && r.name === name);
  if (targets.length !== 1) return 'No unique matching rank role. Ask an admin to check /setroles.';
  const [target] = targets;
  const old = [...member.roles.cache.values()].filter(r =>
    r.id !== target.id && (RANKS.includes(r.name) || r.name === "Doesn't Play Valo"));
  const me = guild.members.me;
  if (!me?.permissions.has(P.ManageRoles) || ![target, ...old].every(role => canManageRank(me, role))) {
    return 'Check Manage Roles, bot role hierarchy and rank role permissions before syncing.';
  }
  if (!member.roles.cache.has(target.id)) await member.roles.add(target.id);
  for (const role of old) await member.roles.remove(role.id);
}

async function formatStats(api, profile, account, mmr, statsFormatter = null) {
  const matchSummary = { wins: 0, losses: 0, kills: 0, deaths: 0, assists: 0, results: [], error: null };
  try {
    const matches = await api.matches(profile);
    for (const match of matches.slice(0, 5)) {
      const players = match?.players?.all_players;
      if (!Array.isArray(players)) continue;
      const player = players.find(p => p?.puuid === profile.puuid);
      if (!player?.stats) continue;
      const team = match.teams?.[player.team?.toLowerCase()];
      if (team?.has_won) { matchSummary.wins++; matchSummary.results.push('W'); }
      else if (team?.has_won === false && (team.rounds_won == null || team.rounds_won !== team.rounds_lost)) {
        matchSummary.losses++;
        matchSummary.results.push('L');
      } else {
        matchSummary.results.push('–');
      }
      matchSummary.kills += player.stats.kills ?? 0;
      matchSummary.deaths += player.stats.deaths ?? 0;
      matchSummary.assists += player.stats.assists ?? 0;
    }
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
  } else {
    rows.push('No recent matches.');
  }
  return rows.join('\n');
}
