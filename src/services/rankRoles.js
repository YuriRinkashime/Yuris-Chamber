import { PermissionFlagsBits as P } from 'discord.js';
import { RANKS } from '../config/valorant.js';
import { getRankRolesKey } from '../utils/database/keys.js';
import { Mutex } from '../utils/mutex.js';

export const ACTIVITY = "Doesn't Play Valo";
const normalize = name => String(name).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const tiers = new Map([[normalize(ACTIVITY), ACTIVITY]]);
for (const tier of RANKS) {
  tiers.set(normalize(tier), tier);
  if (tier !== 'Unranked' && tier !== 'Radiant') {
    for (const division of [1, 2, 3]) tiers.set(normalize(tier) + division, tier);
  }
}

export const rankTier = name => tiers.get(normalize(name));

export async function getRankRoles(client, guildId) {
  return (await client.db.get(getRankRolesKey(guildId))) ?? {};
}

export function resolveRankRole(guild, mappings, rank) {
  const tier = rankTier(rank);
  const cache = guild.roles.cache;
  const explicit = tier && cache.get(mappings[tier]);
  if (explicit) return { role: explicit, source: 'configured' };

  // A role configured for another tier must not also be selected by name.
  const assigned = new Set(Object.values(mappings));
  const candidates = [...cache.values()].filter(role => !assigned.has(role.id));
  for (const name of new Set([rank, tier].filter(Boolean))) {
    const matches = candidates.filter(role => tier
      ? normalize(role.name) === normalize(name)
      : role.name === name);
    if (matches.length === 1) return { role: matches[0], source: 'name' };
    if (matches.length > 1) return { problem: `Multiple roles match **${name}**. Use /ranklink setrole to choose one.` };
  }
  return { missing: true, problem: `No matching role for **${rank}**. Ask an admin to use /setroles or /ranklink setrole.` };
}

export function rankRoleProblem(me, role) {
  const mention = `<@&${role.id}>`;
  if (role.id === me?.guild?.id || role.managed) return `${mention} is an integration role or @everyone.`;
  if (!(role.position < me?.roles?.highest?.position)) {
    return `Role hierarchy blocks ${mention}. Move my highest role above it.`;
  }
  if (role.permissions?.any?.([P.Administrator, P.ManageRoles, P.ManageGuild, P.ManageChannels,
    P.ModerateMembers, P.BanMembers, P.KickMembers, P.ManageMessages, P.ManageWebhooks,
    P.ManageNicknames, P.ManageEvents, P.MentionEveryone, P.ViewAuditLog])) {
    return `${mention} has privileged permissions and cannot be a self-assigned rank.`;
  }
  return null;
}

export function canManageRank(me, role) {
  return Boolean(role && !rankRoleProblem(me, role));
}

export async function rankRoleList(client, guild, names = RANKS) {
  const mappings = await getRankRoles(client, guild.id);
  return names.map(name => {
    const { role, source, missing } = resolveRankRole(guild, mappings, name);
    const value = role ? `<@&${role.id}> (${source})` : missing ? 'missing' : 'ambiguous';
    return `**${name}** — ${value}`;
  }).join('\n');
}

export async function applyRankRoles({ client, guild, member, guildId = guild.id }, rank, activities = []) {
  return Mutex.runExclusive(`rankRoles:${guildId}:${member.id}`, async () => {
    const mappings = await getRankRoles(client, guildId);
    if (!rankTier(rank) && !activities.includes(rank)) return { problem: 'Unknown VALORANT tier.' };
    const { role: target, problem } = resolveRankRole(guild, mappings, rank);
    if (!target) return { problem };
    const mappedIds = new Set(Object.values(mappings));
    const old = [...member.roles.cache.values()].filter(role => role.id !== target.id &&
      (mappedIds.has(role.id) || rankTier(role.name) || activities.includes(role.name)));
    const me = guild.members.me;
    if (!me?.permissions?.has?.(P.ManageRoles)) return { problem: 'I need Manage Roles to update your rank.' };
    for (const role of [target, ...old]) {
      if (role.id === guild.id) return { problem: '@everyone cannot be a rank role.' };
      const blocked = rankRoleProblem(me, role);
      if (blocked) return { problem: blocked };
    }

    // Check every role before changing anything. Add first so a failed grant
    // never leaves the member without their previous rank.
    const added = !member.roles.cache.has(target.id);
    if (added) await member.roles.add(target.id);
    for (const role of old) await member.roles.remove(role.id);
    return { ok: true, changed: added || old.length > 0, added, targetId: target.id, removed: old.map(role => role.id) };
  });
}

export function rankRoleFeedback(outcome) {
  if (outcome.problem) return outcome.problem;
  const removed = outcome.removed.map(id => `<@&${id}>`).join(', ') || 'none';
  return `${outcome.added ? 'Assigned' : 'Already assigned'} <@&${outcome.targetId}>. Removed ${removed}.`;
}
