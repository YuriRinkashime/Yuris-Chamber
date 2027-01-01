// permissionGuard.js

import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { logger } from './logger.js';
import { replyUserError, ErrorTypes } from './errorHandler.js';
import { isCommandOwner } from '../config/bot.js';

/**
 * Read default_member_permissions from a SlashCommandBuilder (or its JSON).
 * @param {import('discord.js').SlashCommandBuilder | object} commandData
 * @returns {bigint | null}
 */
export function getCommandDefaultPermissions(commandData) {
  const value = commandData?.default_member_permissions ?? commandData?.toJSON?.().default_member_permissions;

  if (value == null) {
    return null;
  }

  return BigInt(value);
}

function normalizeRoleId(role) {
  if (!role) {
    return null;
  }

  if (typeof role === 'string') {
    return role;
  }

  if (typeof role === 'object' && role.id) {
    return role.id;
  }

  return null;
}

/**
 * Whether a member holds the guild-configured moderator role (config wizard modRole).
 * @param {import('discord.js').GuildMember | null | undefined} member
 * @param {object | null | undefined} guildConfig
 * @returns {boolean}
 */
export function memberHasConfiguredModeratorRole(member, guildConfig) {
  if (!member || !guildConfig) {
    return false;
  }

  const modRoleId = normalizeRoleId(guildConfig.modRole);

  return Boolean(modRoleId && member.roles?.cache?.has?.(modRoleId));
}

/**
 * Zero is reserved for owner-only commands. Discord permits administrators
 * to invoke these by default, so the runtime check must still reject them.
 */
export function memberMeetsCommandPermissions(member, required) {
  if (required == null) return true;
  if (required === 0n) return false;
  return member?.permissions?.has?.(required) === true;
}

function hasPermissionBit(interaction, bit) {
  const permissions = interaction?.memberPermissions ?? interaction?.member?.permissions;
  return permissions?.has?.(bit) === true;
}

export function isServerAdmin(interaction) {
  return isCommandOwner(interaction?.user?.id) || hasPermissionBit(interaction, PermissionFlagsBits.Administrator);
}

export function canManageServer(interaction) {
  return isServerAdmin(interaction) || hasPermissionBit(interaction, PermissionFlagsBits.ManageGuild);
}

export function memberHasModerationCommandAccess(member) {
  return isCommandOwner(member?.id) || memberMeetsCommandPermissions(member, PermissionFlagsBits.Administrator);
}

export function denyAdmin(interaction, content = 'Administrator permission or bot owner access is required.') {
  const payload = { content, flags: MessageFlags.Ephemeral };
  if (interaction.deferred || interaction.replied) return interaction.followUp(payload);
  return interaction.reply(payload);
}

/**
 * Check moderation command access and reply when denied.
 * @returns {Promise<boolean>}
 */
export async function checkModerationPermissions(
  interaction,
  guildConfig,
  requiredPermissions,
  errorMessage = 'You do not have permission to use this command.'
) {
  if (isServerAdmin(interaction)) {
    return true;
  }

  await replyUserError(interaction, {
    type: ErrorTypes.PERMISSION,
    message: errorMessage,
    context: { source: 'permissionGuard.checkModerationPermissions' },
  });

  logger.warn('[PERMISSION_DENIED] Moderation command blocked', {
    userId: interaction.user?.id,
    guildId: interaction.guildId,
    command: interaction.commandName,
  });

  return false;
}

export function canRunCommand(interaction, command) {
  const required = getCommandDefaultPermissions(command?.data);
  if (required == null || isCommandOwner(interaction?.user?.id)) return true;
  return required !== 0n && hasPermissionBit(interaction, required);
}

export async function enforceDefaultCommandPermissions(interaction, command) {
  if (canRunCommand(interaction, command)) return true;
  await denyAdmin(interaction, getCommandDefaultPermissions(command.data) === 0n
    ? 'Only bot owners can use this command.' : undefined);
  return false;
}

export function isAdmin(member) {
  if (!member) return false;
  return memberMeetsCommandPermissions(member, PermissionFlagsBits.Administrator);
}

export function isModerator(member, guildConfig = null) {
  if (!member) return false;
  if (memberHasConfiguredModeratorRole(member, guildConfig)) {
    return true;
  }
  return member.permissions?.has?.([
    PermissionFlagsBits.Administrator,
    PermissionFlagsBits.ManageGuild
  ]) === true;
}

export function hasPermission(member, permissions) {
  if (!member) return false;
  return member.permissions.has(permissions);
}

export function botHasPermission(channel, permissions) {
  if (!channel || !channel.guild) return false;
  const botMember = channel.guild.members.me;
  if (!botMember) return false;
  return channel.permissionsFor(botMember).has(permissions);
}

export async function checkUserPermissions(
  interaction,
  requiredPermissions,
  errorMessage = 'You do not have permission to use this command.'
) {
  const member = interaction.member;

  if (!member.permissions.has(requiredPermissions)) {
    await replyUserError(interaction, {
      type: ErrorTypes.PERMISSION,
      message: errorMessage,
      context: { source: 'permissionGuard.checkUserPermissions' }
    });

    logger.warn(
      `[PERMISSION_DENIED] User ${member.id} attempted command ${interaction.commandName} in guild ${interaction.guildId}`
    );
    return false;
  }

  return true;
}

export async function checkBotPermissions(
  interaction,
  requiredPermissions,
  channel = null
) {
  const targetChannel = channel || interaction.channel;

  if (!targetChannel || !targetChannel.guild) {
    await replyUserError(interaction, {
      type: ErrorTypes.UNKNOWN,
      message: 'Could not determine channel.',
      context: { source: 'permissionGuard.checkBotPermissions' }
    });
    return false;
  }

  const botMember = targetChannel.guild.members.me;
  if (!botMember) {
    await replyUserError(interaction, {
      type: ErrorTypes.UNKNOWN,
      message: 'Could not find bot member in this guild.',
      context: { source: 'permissionGuard.checkBotPermissions' }
    });
    return false;
  }

  const permissions = targetChannel.permissionsFor(botMember);
  const missingPerms = [];

  const permArray = Array.isArray(requiredPermissions) ? requiredPermissions : [requiredPermissions];
  for (const perm of permArray) {
    if (!permissions.has(perm)) {
      missingPerms.push(perm);
    }
  }

  if (missingPerms.length > 0) {
    await replyUserError(interaction, {
      type: ErrorTypes.PERMISSION,
      message: `I need the following permissions in ${targetChannel}: ${missingPerms.join(', ')}`,
      context: { source: 'permissionGuard.checkBotPermissions', subtype: 'bot_permission' }
    });

    logger.warn(
      `[BOT_PERMISSION_DENIED] Bot missing permissions [${missingPerms.join(', ')}] in channel ${targetChannel.id}`
    );
    return false;
  }

  return true;
}

function hashUserId(userId) {

  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    const char = userId.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16).substring(0, 8);
}

export function auditPermissionCheck(userId, action, allowed, reason = null) {

  const userHash = hashUserId(userId);

  if (allowed) {
    logger.debug('[PERMISSION_AUDIT] Permission granted', { action, userHash });
  } else {
    const denyReason = reason || 'insufficient_permissions';
    logger.warn('[PERMISSION_AUDIT] Permission denied', { action, userHash, reason: denyReason });
  }
}

export default {
  isAdmin,
  isModerator,
  hasPermission,
  botHasPermission,
  getCommandDefaultPermissions,
  memberHasConfiguredModeratorRole,
  memberHasModerationCommandAccess,
  memberMeetsCommandPermissions,
  checkModerationPermissions,
  enforceDefaultCommandPermissions,
  checkUserPermissions,
  checkBotPermissions,
  auditPermissionCheck
};
