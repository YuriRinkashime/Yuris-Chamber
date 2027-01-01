import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { isServerAdmin } from '../utils/permissionGuard.js';
import { RANKS } from '../config/valorant.js';
import { getJoinToCreateConfigKey } from '../utils/database/keys.js';
import { Mutex } from '../utils/mutex.js';
import { resolveLogChannel } from './loggingService.js';
import { ACTIVITY, canManageRank, getRankRoles, resolveRankRole } from './rankRoles.js';

export const canAudit = i => i.guildId && isServerAdmin(i);

export async function checkServer({ guild, client }, config) {
  const me = guild.members.me;
  const roles = guild.roles.cache;
  const channels = guild.channels.cache;
  const lobby = await client.db.get(getJoinToCreateConfigKey(guild.id));
  const guildName = String(guild?.name || 'Server').trim() || 'Server';
  const lines = [`**${guildName} · Server audit**`];
  function check(label, errors, unset = false) {
    const status = unset ? 'WARN' : errors.length ? 'FAIL' : 'PASS';
    const detail = unset ? 'not configured' : errors.join(', ');
    const summary = detail.length > 220 ? detail.slice(0, 210) + '…' : detail;
    lines.push(`**${status}** · ${label}${summary ? ' — ' + summary : ''}`);
  }
  const required = ['ManageRoles', 'ManageChannels', 'ModerateMembers', 'Connect', 'Speak', 'MoveMembers'];
  check('Guild permissions', required.filter(p => !me.permissions.has(P[p])));

  function hierarchy(label, items, rank = false) {
    const issues = [];
    for (const [name, role, duplicate] of items) {
      if (duplicate) issues.push(`${name} duplicated`);
      else if (!role) issues.push(`${name} missing`);
      else if (role.managed || role.position >= me.roles.highest.position) issues.push(`${name} managed or too high`);
      else if (rank && !canManageRank(me, role)) issues.push(`${name} privileged`);
    }
    check(label, issues, !items.length);
  }
  const byName = name => {
    const matches = [...roles.values()].filter(r => r.name === name);
    return [name, matches[0], matches.length > 1];
  };
  hierarchy('Verified', [byName('Verified')]);
  const mappings = await getRankRoles(client, guild.id);
  hierarchy('VALORANT roles', [...RANKS, ACTIVITY].map(name => {
    const { role, missing } = resolveRankRole(guild, mappings, name);
    return [name, role, !role && !missing];
  }), true);
  hierarchy('Level rewards', Object.entries(config.leveling?.roleRewards ?? {})
    .map(([level, id]) => [`Level ${level}`, roles.get(id)]));
  hierarchy('Birthday role', config.birthdayRoleId ? [['Birthday', roles.get(config.birthdayRoleId)]] : []);

  function destination(label, id, permissions = ['ViewChannel', 'SendMessages', 'EmbedLinks']) {
    const channel = channels.get(id);
    if (!channel) return check(label, ['channel missing'], !id);
    const allowed = channel.permissionsFor(me);
    check(`${label} <#${id}>`, permissions.filter(p => !allowed?.has(P[p])));
  }
  destination('/verify', config.verification?.channelId);
  destination('/tempvc', lobby?.lobbyId, ['ViewChannel', 'Connect', 'Speak', 'MoveMembers', 'ManageChannels']);
  if (lobby?.categoryId) destination('Squad category', lobby.categoryId,
    ['ViewChannel', 'ManageChannels', 'ManageRoles', 'Connect', 'Speak', 'SendMessages']);
  destination('/levelchannel', config.leveling?.levelUpChannel);
  if (!config.logging?.enabled) lines.push('**WARN** · Logging is disabled');
  for (const type of ['audit', 'reports']) {
    destination(`Logging · ${type}`, resolveLogChannel(config, type));
  }

  try {
    const rules = await guild.autoModerationRules.fetch();
    lines.push(`**${rules.size ? 'PASS' : 'WARN'}** · AutoMod · ${rules.size} rules`);
  } catch {
    lines.push('**WARN** · AutoMod count unavailable. Check Manage Server.');
  }
  return { content: lines.join('\n'), allowedMentions: { parse: [] } };
}

const recommended = ['lfg', 'clips-and-highlights', 'crosshairs', 'music-requests', 'mod-logs'];

async function missing(guild) {
  const channels = await guild.channels.fetch();
  const names = new Set([...channels.values()].filter(Boolean).map(c => c.name.toLowerCase()));
  return recommended.filter(name => !names.has(name));
}

export async function scaffoldPreview(i) {
  const names = await missing(i.guild);
  if (!names.length) return { content: 'All recommended channels already exist.' };
  const mask = recommended.map(name => Number(names.includes(name))).join('');
  const confirm = new ButtonBuilder().setCustomId(`serveraudit:${i.guildId}:${i.user.id}:${mask}`)
    .setLabel('Confirm Create').setStyle(ButtonStyle.Primary);
  return {
    content: ['**Channel preview · No changes yet**', ...names.map(name =>
      `• #${name}${name === 'mod-logs' ? ' (private to admins and bot)' : ''}`)].join('\n'),
    components: [new ActionRowBuilder().addComponents(confirm).toJSON()],
  };
}

export function createMissing(guild, mask) {
  return Mutex.runExclusive(`scaffold:${guild.id}`, async () => {
    const names = await missing(guild);
    const created = [], failed = [];
    for (const name of names) {
      if (mask[recommended.indexOf(name)] !== '1') continue;
      const options = { name, type: ChannelType.GuildText, reason: `Confirmed ${guild?.name || 'server'} scaffold` };
      if (name === 'mod-logs') {
        options.permissionOverwrites = [
          { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
          { id: guild.members.me.id, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks] },
        ];
      }
      try {
        await guild.channels.create(options);
        created.push('#' + name);
      } catch {
        failed.push('#' + name);
      }
    }
    const content = [created.length ? `Created ${created.join(', ')}.` : 'No channels created.'];
    if (failed.length) content.push(`Could not create ${failed.join(', ')}. Check bot permissions.`);
    return { content: content.join('\n'), components: [] };
  });
}
