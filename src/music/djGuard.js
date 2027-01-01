import { PermissionFlagsBits } from 'discord.js';
import { isCommandOwner } from '../config/bot.js';

const REQUESTER_ALLOWED_ACTIONS = new Set(['skip', 'pause', 'resume', 'toggle']);
const OPEN_VC_ACTIONS = new Set(['play', 'volume', 'vol_down', 'vol_up']);

function hasMemberPermission(member, bit) {
  if (!member?.permissions) return false;
  if (typeof member.permissions.has === 'function') {
    return member.permissions.has(bit);
  }
  return Boolean(member.permissions & bit);
}

function hasMemberRole(member, roleId) {
  if (!roleId || !member?.roles) return false;
  if (member.roles.cache && typeof member.roles.cache.has === 'function') {
    return member.roles.cache.has(roleId);
  }
  if (Array.isArray(member.roles)) {
    return member.roles.includes(roleId);
  }
  return false;
}

export function countHumanListeners(voiceChannel) {
  // Guild members may be evicted from the bounded cache while still in voice.
  const states = voiceChannel?.guild?.voiceStates?.cache;
  if (states) {
    let count = 0;
    for (const state of states.values()) {
      if (state.channelId === voiceChannel.id && !state.member?.user?.bot && state.id !== voiceChannel.client?.user?.id) count++;
    }
    return count;
  }
  const members = voiceChannel?.members;
  if (!members) return null;
  if (typeof members.filter === 'function') {
    const humans = members.filter((m) => !m?.user?.bot);
    return typeof humans.size === 'number' ? humans.size : humans.length;
  }
  if (Array.isArray(members)) {
    return members.filter((m) => !m?.user?.bot).length;
  }
  if (members instanceof Map) {
    let count = 0;
    for (const m of members.values()) {
      if (!m?.user?.bot) count += 1;
    }
    return count;
  }
  return null;
}

function extractRequesterId(track) {
  const req = track?.requester;
  if (!req) return null;
  if (typeof req === 'string') return req;
  return req.id ? String(req.id) : null;
}

/**
 * Evaluate whether a member is allowed to perform a music action.
 *
 * Rules:
 * - When `requireVoiceChannel` is true, the caller must be in a voice channel.
 * - When the bot already has an active player in a voice channel, the caller
 *   MUST be in the same voice channel.
 * - Queueing via /play and volume adjustments (0-100 cap) are open to members in the same voice channel.
 * - Reconnecting during playback requires DJ or staff.
 * - For other actions when `requireDj` is true, allow if:
 *   1. Bot owner
 *   2. ManageGuild or Administrator permission
 *   3. Holds the guild's configured DJ role
 *   4. Alone in the voice channel with the bot
 *   5. Current track requester (for skip/pause/resume/toggle)
 */
export function evaluateMusicAccess({
  userId,
  member,
  player = null,
  guildMusicConfig = null,
  action = 'control',
  requireVoiceChannel = true,
  requireDj = true,
} = {}) {
  const actorId = String(userId || member?.id || member?.user?.id || '');
  const memberVoiceChannel = member?.voice?.channel ?? null;
  const memberVoiceChannelId = member?.voice?.channelId ?? memberVoiceChannel?.id ?? null;
  const botVoiceChannelId = player?.voiceChannelId ?? player?.options?.voiceChannelId ?? null;

  if (requireVoiceChannel) {
    if (!memberVoiceChannelId) {
      return {
        allowed: false,
        code: 'NOT_IN_VOICE',
        reason: 'You need to join a voice channel first.',
      };
    }

    if (botVoiceChannelId && memberVoiceChannelId !== botVoiceChannelId) {
      return {
        allowed: false,
        code: 'WRONG_VOICE_CHANNEL',
        reason: `You must be in <#${botVoiceChannelId}> to control playback.`,
      };
    }
  }

  if (OPEN_VC_ACTIONS.has(action) || !requireDj) {
    return { allowed: true, code: 'OPEN', by: 'open' };
  }

  if (isCommandOwner(actorId)) {
    return { allowed: true, code: 'ALLOWED', by: 'owner' };
  }

  if (
    hasMemberPermission(member, PermissionFlagsBits.Administrator) ||
    hasMemberPermission(member, PermissionFlagsBits.ManageGuild)
  ) {
    return { allowed: true, code: 'ALLOWED', by: 'permission' };
  }

  const djRoleId = guildMusicConfig?.djRoleId ?? null;
  if (djRoleId && hasMemberRole(member, djRoleId)) {
    return { allowed: true, code: 'ALLOWED', by: 'dj_role' };
  }

  if (action === 'reconnect') {
    if (!player?.playing && !player?.paused && !player?.queue?.current) {
      return { allowed: true, code: 'ALLOWED', by: 'idle' };
    }
    return { allowed: false, code: 'DJ_REQUIRED', reason: 'Only a DJ or server manager can reconnect during playback.' };
  }

  const humanCount = countHumanListeners(memberVoiceChannel);
  if (humanCount !== null && humanCount === 1 && memberVoiceChannelId && (!botVoiceChannelId || memberVoiceChannelId === botVoiceChannelId)) {
    return { allowed: true, code: 'ALLOWED', by: 'alone' };
  }

  if (REQUESTER_ALLOWED_ACTIONS.has(action)) {
    const requesterId = extractRequesterId(player?.queue?.current);
    if (requesterId && actorId && requesterId === actorId) {
      return { allowed: true, code: 'ALLOWED', by: 'requester' };
    }
  }

  const roleHint = djRoleId ? `the <@&${djRoleId}> DJ role` : 'the DJ role';
  return {
    allowed: false,
    code: 'DJ_REQUIRED',
    reason: `This action requires ${roleHint}, Manage Server permission, or being alone with the bot in voice.`,
  };
}
