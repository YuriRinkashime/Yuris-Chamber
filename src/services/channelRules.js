import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { isOwner } from '../config/bot.js';
import { getChannelRulesKey } from '../utils/database/keys.js';
import {
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
} from '../utils/componentsV2.js';

export const CHANNEL_RULE_CATEGORIES = Object.freeze([
  { key: 'music', label: 'Music' },
  { key: 'valorant', label: 'VALORANT' },
  { key: 'core', label: 'Core' },
  { key: 'fun', label: 'Fun' },
  { key: 'utility', label: 'Utility' },
]);

export const CHANNEL_RULE_CATEGORY_KEYS = new Set(
  CHANNEL_RULE_CATEGORIES.map((entry) => entry.key),
);

function uniqueStrings(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeChannelMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = String(key || '').trim().toLowerCase();
    if (!cleanKey) continue;
    const channels = uniqueStrings(value);
    if (channels.length > 0) {
      result[cleanKey] = channels;
    }
  }
  return result;
}

export function createDefaultChannelRules() {
  return {
    commands: {},
    categories: {},
    allowMusicInVoiceChats: true,
    bypassRoles: [],
  };
}

export function normalizeChannelRules(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultChannelRules();
  }
  return {
    commands: normalizeChannelMap(raw.commands),
    categories: normalizeChannelMap(raw.categories),
    allowMusicInVoiceChats:
      typeof raw.allowMusicInVoiceChats === 'boolean' ? raw.allowMusicInVoiceChats : true,
    bypassRoles: uniqueStrings(raw.bypassRoles),
  };
}

export function normalizeCategoryKey(category) {
  return String(category || '').trim().toLowerCase();
}

export function normalizeCommandKey(commandName) {
  return String(commandName || '').trim().toLowerCase().replace(/^\//, '');
}

export function hasChannelRulesAdminAccess(interaction) {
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

function memberHasAnyRole(member, roleIds) {
  if (!member || !Array.isArray(roleIds) || roleIds.length === 0) return false;
  const cache = member.roles?.cache;
  if (cache && typeof cache.has === 'function') {
    return roleIds.some((id) => cache.has(id));
  }
  if (Array.isArray(member.roles)) {
    return roleIds.some((id) => member.roles.includes(id));
  }
  return false;
}

function resolveDisplayChannelIds(allowedChannelIds, guild) {
  const ids = uniqueStrings(allowedChannelIds);
  const cache = guild?.channels?.cache;
  if (cache && typeof cache.has === 'function' && cache.size > 0) {
    return {
      existing: ids.filter((id) => cache.has(id)),
      hadDeleted: ids.some((id) => !cache.has(id)),
    };
  }
  return { existing: ids, hadDeleted: false };
}

export function formatChannelRuleViolation({
  commandName,
  scope,
  target,
  allowedChannelIds,
  allowVoiceHint = false,
  guild = null,
}) {
  const { existing } = resolveDisplayChannelIds(allowedChannelIds, guild);
  const label = scope === 'command' ? `\`/${commandName}\`` : `**${target}** commands`;

  if (existing.length === 0) {
    const voiceSuffix = allowVoiceHint ? ' You can still use Music commands in any voice channel chat.' : '';
    return `🚫 ${label} cannot be used here, and the configured channel(s) are no longer available. Ask a server manager to update \`/channelrules\`.${voiceSuffix}`;
  }

  const mentions = existing.map((id) => `<#${id}>`).join(', ');
  const voiceSuffix = allowVoiceHint ? ' (or in any voice channel chat)' : '';
  return `📍 Please use ${label} in ${mentions}${voiceSuffix}.`;
}

export function evaluateChannelRule({ interaction, command, rules, guild = interaction?.guild }) {
  // 1. Bot owners, guild owner, and members with Administrator or ManageGuild always bypass.
  if (hasChannelRulesAdminAccess(interaction)) {
    return { allowed: true, reason: 'admin_bypass' };
  }

  const normalized = normalizeChannelRules(rules);

  // 2. Configured bypass roles bypass all channel rules.
  if (memberHasAnyRole(interaction?.member, normalized.bypassRoles)) {
    return { allowed: true, reason: 'role_bypass' };
  }

  const commandName = normalizeCommandKey(interaction?.commandName ?? command?.data?.name);
  const categoryKey = normalizeCategoryKey(command?.category);
  const isMusic = categoryKey === 'music';
  const rawChannel = interaction?.channel;
  const id = interaction?.channelId ?? rawChannel?.id;
  const cachedChannel = guild?.channels?.cache?.get?.(id);
  const channel = rawChannel?.partial || rawChannel?.type == null ? cachedChannel ?? rawChannel : rawChannel;
  const isVoiceBased = [channel, rawChannel, cachedChannel].some(candidate =>
    candidate?.type === ChannelType.GuildVoice || candidate?.type === ChannelType.GuildStageVoice
    || candidate?.isVoiceBased?.() === true);
  const isThread = typeof channel?.isThread === 'function'
    ? Boolean(channel.isThread())
    : (channel?.type === ChannelType.PublicThread
      || channel?.type === ChannelType.PrivateThread
      || channel?.type === ChannelType.AnnouncementThread);

  // 4. Music commands are automatically permitted in voice channel text chats when enabled.
  if (isMusic && normalized.allowMusicInVoiceChats && isVoiceBased) {
    return { allowed: true, reason: 'voice_music_allowed' };
  }

  // 3. Command-specific rule takes precedence over category rule.
  const commandChannels = normalized.commands[commandName];
  const categoryChannels = normalized.categories[categoryKey];

  let activeRule = null;
  if (Array.isArray(commandChannels) && commandChannels.length > 0) {
    activeRule = { scope: 'command', target: commandName, allowedChannelIds: commandChannels };
  } else if (Array.isArray(categoryChannels) && categoryChannels.length > 0) {
    activeRule = { scope: 'category', target: categoryKey, allowedChannelIds: categoryChannels };
  }

  if (!activeRule) {
    return { allowed: true, reason: 'no_rule' };
  }

  const candidateIds = new Set();
  const currentChannelId = interaction?.channelId ?? channel?.id;
  if (currentChannelId) candidateIds.add(String(currentChannelId));
  if (isThread && channel?.parentId) {
    candidateIds.add(String(channel.parentId));
  }

  const matched = activeRule.allowedChannelIds.some((id) => candidateIds.has(id));
  if (matched) {
    return { allowed: true, reason: 'channel_allowed' };
  }

  const allowVoiceHint = isMusic && normalized.allowMusicInVoiceChats;
  const message = formatChannelRuleViolation({
    commandName,
    scope: activeRule.scope,
    target: activeRule.target,
    allowedChannelIds: activeRule.allowedChannelIds,
    allowVoiceHint,
    guild,
  });

  return {
    allowed: false,
    reason: `${activeRule.scope}_restricted`,
    scope: activeRule.scope,
    target: activeRule.target,
    allowedChannelIds: activeRule.allowedChannelIds,
    message,
  };
}

export async function getChannelRules(client, guildId) {
  if (!client?.db || typeof client.db.get !== 'function') {
    throw new Error('Database unavailable for channel rules read');
  }
  const raw = await client.db.get(getChannelRulesKey(guildId));
  return normalizeChannelRules(raw);
}

export async function checkChannelRules(client, interaction, command) {
  if (!interaction?.guildId) return { allowed: true, reason: 'dm' };
  if (hasChannelRulesAdminAccess(interaction)) {
    return { allowed: true, reason: 'admin_bypass' };
  }
  if (!client?.db || typeof client.db.get !== 'function') {
    return { allowed: true, reason: 'no_db' };
  }
  const rules = await getChannelRules(client, interaction.guildId);
  return evaluateChannelRule({ interaction, command, rules, guild: interaction.guild });
}

export async function addCommandChannelRule(client, guildId, commandName, channelId) {
  const cmdKey = normalizeCommandKey(commandName);
  const chanId = String(channelId || '').trim();
  if (!cmdKey || !chanId) throw new Error('Command name and channel ID are required.');

  const key = getChannelRulesKey(guildId);
  const next = await client.db.updateAtomic(key, (raw) => {
    const current = normalizeChannelRules(raw);
    const list = current.commands[cmdKey] ?? [];
    current.commands[cmdKey] = uniqueStrings([...list, chanId]);
    return current;
  });
  return normalizeChannelRules(next);
}

export async function clearCommandChannelRule(client, guildId, commandName, channelId = null) {
  const cmdKey = normalizeCommandKey(commandName);
  if (!cmdKey) throw new Error('Command name is required.');

  const key = getChannelRulesKey(guildId);
  const next = await client.db.updateAtomic(key, (raw) => {
    const current = normalizeChannelRules(raw);
    if (!current.commands[cmdKey]) return current;
    if (channelId) {
      const remaining = current.commands[cmdKey].filter((id) => id !== String(channelId));
      if (remaining.length > 0) current.commands[cmdKey] = remaining;
      else delete current.commands[cmdKey];
    } else {
      delete current.commands[cmdKey];
    }
    return current;
  });
  return normalizeChannelRules(next);
}

export async function addCategoryChannelRule(client, guildId, categoryKey, channelId) {
  const catKey = normalizeCategoryKey(categoryKey);
  const chanId = String(channelId || '').trim();
  if (!CHANNEL_RULE_CATEGORY_KEYS.has(catKey)) {
    throw new Error(`Unsupported category: ${categoryKey}`);
  }
  if (!chanId) throw new Error('Channel ID is required.');

  const key = getChannelRulesKey(guildId);
  const next = await client.db.updateAtomic(key, (raw) => {
    const current = normalizeChannelRules(raw);
    const list = current.categories[catKey] ?? [];
    current.categories[catKey] = uniqueStrings([...list, chanId]);
    return current;
  });
  return normalizeChannelRules(next);
}

export async function clearCategoryChannelRule(client, guildId, categoryKey, channelId = null) {
  const catKey = normalizeCategoryKey(categoryKey);
  if (!CHANNEL_RULE_CATEGORY_KEYS.has(catKey)) {
    throw new Error(`Unsupported category: ${categoryKey}`);
  }

  const key = getChannelRulesKey(guildId);
  const next = await client.db.updateAtomic(key, (raw) => {
    const current = normalizeChannelRules(raw);
    if (!current.categories[catKey]) return current;
    if (channelId) {
      const remaining = current.categories[catKey].filter((id) => id !== String(channelId));
      if (remaining.length > 0) current.categories[catKey] = remaining;
      else delete current.categories[catKey];
    } else {
      delete current.categories[catKey];
    }
    return current;
  });
  return normalizeChannelRules(next);
}

export async function setVoiceMusicAllowed(client, guildId, enabled) {
  const key = getChannelRulesKey(guildId);
  const next = await client.db.updateAtomic(key, (raw) => {
    const current = normalizeChannelRules(raw);
    current.allowMusicInVoiceChats = Boolean(enabled);
    return current;
  });
  return normalizeChannelRules(next);
}

export async function resetChannelRules(client, guildId) {
  await client.db.delete(getChannelRulesKey(guildId));
  return createDefaultChannelRules();
}

function formatChannelList(ids, guild) {
  const cache = guild?.channels?.cache;
  const hasCache = cache && typeof cache.has === 'function' && cache.size > 0;
  return ids
    .map((id) => (hasCache && !cache.has(id) ? `*(deleted channel)*` : `<#${id}>`))
    .join(', ');
}

export function buildChannelRulesViewPayload(rules, guild = null, { edit = true } = {}) {
  const normalized = normalizeChannelRules(rules);
  const guildLabel = guild?.name ? `${guild.name} · ` : '';

  const categoryEntries = Object.entries(normalized.categories).sort(([a], [b]) => a.localeCompare(b));
  const commandEntries = Object.entries(normalized.commands).sort(([a], [b]) => a.localeCompare(b));

  const categoryLines = categoryEntries.length
    ? categoryEntries.map(([cat, ids]) => `• **${cat}** → ${formatChannelList(ids, guild)}`)
    : ['_No category restrictions configured._'];

  const commandLines = commandEntries.length
    ? commandEntries.map(([cmd, ids]) => `• \`/${cmd}\` → ${formatChannelList(ids, guild)}`)
    : ['_No command-specific restrictions configured._'];

  const bypassText = normalized.bypassRoles.length
    ? normalized.bypassRoles.map((id) => `<@&${id}>`).join(', ')
    : '_None_';

  const container = createContainer({
    accentColor: 'info',
    components: [
      textDisplay(
        `### 🚦 ${guildLabel}Channel Rules\n**Music in Voice Chats:** ${normalized.allowMusicInVoiceChats ? 'Enabled' : 'Disabled'}\n**Bypass Roles:** ${bypassText}`,
        500,
      ),
      separator(),
      textDisplay(`**Category Rules (${categoryEntries.length})**\n${categoryLines.join('\n')}`, 1400),
      separator(),
      textDisplay(`**Command Rules (${commandEntries.length})**\n${commandLines.join('\n')}`, 1600),
      textDisplay('-# Command rules override category rules · Owners, Admins & Manage Server always bypass', 160),
    ],
  });

  return buildV2Payload(container, {
    ephemeral: !edit,
    edit,
    allowedMentions: { parse: [] },
  });
}
