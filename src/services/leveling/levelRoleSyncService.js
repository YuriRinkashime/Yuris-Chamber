import { PermissionFlagsBits } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { getLevelingConfig, getUserLevelData, updateLevelRewards } from './leveling.js';

import { getUserLevelPrefix } from '../../utils/database/keys.js';

async function listLevelUserIds(client, guildId) {
    if (!client.db) return [];
    const userIds = new Set();
    const prefixes = [
      getUserLevelPrefix(guildId),
      `guild:${guildId}:leveling:users:`,
      `${guildId}:leveling:users:`,
    ];

    // Prefer prefix list; also full scan fallback (Mongo)
    let keys = [];
    if (typeof client.db.list === 'function') {
      for (const prefix of prefixes) {
        const part = await client.db.list(prefix).catch(() => []);
        if (Array.isArray(part)) keys.push(...part);
      }
      if (keys.length === 0) {
        const all = await client.db.list('guild:').catch(() => []);
        if (Array.isArray(all)) {
          keys = all.filter(
            (k) =>
              typeof k === 'string' &&
              (k.includes(`:${guildId}:leveling:users:`) ||
                k.startsWith(`guild:${guildId}:leveling:users:`)),
          );
        }
      }
    }

    for (const key of keys) {
      if (typeof key !== 'string') continue;
      const m = key.match(/leveling:users:(\d{17,20})$/);
      if (m) userIds.add(m[1]);
    }

    return [...userIds];
}

/**
 * Determine the single highest configured milestone role where milestoneLevel <= memberLevel.
 * Returns { targetLevel, targetRoleId, allRewardRoleIds }.
 */
export function resolveTargetLevelRole(roleRewards, memberLevel) {
    const level = Number(memberLevel ?? 0);
    const entries = Object.entries(roleRewards || {})
      .map(([lvlStr, roleId]) => [Number(lvlStr), typeof roleId === 'string' ? roleId.trim() : ''])
      .filter(([lvl, roleId]) => Number.isInteger(lvl) && lvl > 0 && roleId.length > 0)
      .sort((a, b) => a[0] - b[0]);

    const allRewardRoleIds = [...new Set(entries.map(([, roleId]) => roleId))];
    let targetLevel = null;
    let targetRoleId = null;

    if (Number.isFinite(level)) {
      for (const [milestoneLevel, roleId] of entries) {
        if (milestoneLevel <= level) {
          targetLevel = milestoneLevel;
          targetRoleId = roleId;
        }
      }
    }

    return { targetLevel, targetRoleId, allRewardRoleIds };
}

/**
 * Check whether the bot can safely assign/remove a reward role under Discord permissions and hierarchy.
 */
export function canManageLevelRole(guild, role) {
    if (!role || role.id === guild?.id || role.managed || role.editable === false) {
      return false;
    }
    const me = guild?.members?.me;
    if (me?.permissions && typeof me.permissions.has === 'function' && !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return false;
    }
    if (
      me?.roles?.highest
      && typeof me.roles.highest.position === 'number'
      && typeof role.position === 'number'
      && !(role.position < me.roles.highest.position)
    ) {
      return false;
    }
    return true;
}

async function resolveGuildRole(guild, roleId, fallbackRole = null) {
    return (
      guild?.roles?.cache?.get?.(roleId)
      || (typeof guild?.roles?.fetch === 'function' ? await guild.roles.fetch(roleId).catch(() => null) : null)
      || fallbackRole
      || null
    );
}

/**
 * Enforce single-tier level reward roles for a member:
 * - Add the single highest earned milestone role (if missing and manageable).
 * - Remove every other configured level reward role the member currently holds.
 */
export async function syncMemberLevelRole(guild, member, roleRewards, memberLevel, { reason = 'Level role sync' } = {}) {
    const { targetLevel, targetRoleId, allRewardRoleIds } = resolveTargetLevelRole(roleRewards, memberLevel);
    const result = {
      targetLevel,
      targetRoleId,
      addedRoleId: null,
      removedRoleIds: [],
      errors: 0,
    };

    if (!guild || !member?.roles?.cache || allRewardRoleIds.length === 0) {
      return result;
    }

    // 1. Add target role if earned and not already held
    if (targetRoleId && !member.roles.cache.has(targetRoleId)) {
      const role = await resolveGuildRole(guild, targetRoleId);
      if (!role) {
        logger.warn(`Role ${targetRoleId} not found for level ${targetLevel} reward in guild ${guild.id}`);
        result.errors += 1;
      } else if (!canManageLevelRole(guild, role)) {
        logger.warn(`Cannot manage level ${targetLevel} reward role ${role.id} in guild ${guild.id} (hierarchy/managed/permissions)`);
        result.errors += 1;
      } else if (typeof member.roles.add === 'function') {
        try {
          await member.roles.add(role, `${reason} (Level ${targetLevel})`);
          result.addedRoleId = targetRoleId;
          logger.info(`✅ Awarded role ${role.name ?? role.id} to ${member.user?.tag ?? member.id} for reaching level ${targetLevel}`);
        } catch (error) {
          result.errors += 1;
          logger.warn(`Failed to award level ${targetLevel} role ${role.id} to ${member.id ?? member.user?.id} in guild ${guild.id}:`, error.message);
        }
      }
    }

    // 2. Remove every other configured level reward role currently held by the member
    for (const roleId of allRewardRoleIds) {
      if (roleId === targetRoleId) continue;
      if (!member.roles.cache.has(roleId)) continue;

      const role = await resolveGuildRole(guild, roleId, member.roles.cache.get(roleId));
      if (!role) continue;
      if (!canManageLevelRole(guild, role)) {
        logger.warn(`Cannot remove outdated level reward role ${role.id} from ${member.id ?? member.user?.id} in guild ${guild.id} (hierarchy/managed/permissions)`);
        result.errors += 1;
        continue;
      }
      if (typeof member.roles.remove !== 'function') continue;

      try {
        await member.roles.remove(role, `${reason} (single-tier cleanup)`);
        result.removedRoleIds.push(roleId);
      } catch (error) {
        result.errors += 1;
        logger.warn(`Failed to remove outdated level role ${role.id} from ${member.id ?? member.user?.id} in guild ${guild.id}:`, error.message);
      }
    }

    return result;
}

export async function reconcileLevelRoles(client, guildId = null, { userId = null } = {}) {
    const summary = {
        scannedGuilds: 0,
        prunedRewardEntries: 0,
        rolesReAwarded: 0,
        rolesRemoved: 0,
        errors: 0,
    };

    const guilds = guildId
        ? [client.guilds.cache.get(guildId)].filter(Boolean)
        : [...client.guilds.cache.values()];

    for (const guild of guilds) {
        summary.scannedGuilds += 1;

        try {
            const cfg = await getLevelingConfig(client, guild.id);
            if (cfg.enabled === false) continue;

            const rewards = { ...(cfg.roleRewards || {}) };
            if (Object.keys(rewards).length === 0) continue;

            const missing = [];

            for (const [level, roleId] of Object.entries(rewards)) {
                const role =
                    guild.roles.cache.get(roleId) || (await guild.roles.fetch(roleId));
                if (!role) {
                    delete rewards[level];
                    missing.push([level, roleId]);
                }
            }

            if (missing.length) {
                // An admin may have replaced a missing role during the Discord lookup.
                let pruned;
                await updateLevelRewards(client, guild.id, current => {
                    pruned = missing.filter(([level, id]) => current[level] === id);
                    for (const [level] of pruned) delete current[level];
                    return pruned.length > 0;
                });
                summary.prunedRewardEntries += pruned.length;
                for (const [level, roleId] of pruned) {
                    logger.warn(`Removed missing level ${level} reward role ${roleId} from config in guild ${guild.id}`);
                }
            }

            if (Object.keys(rewards).length === 0) continue;

            const userIds = userId ? [userId] : await listLevelUserIds(client, guild.id);

            for (const uid of userIds) {
                const levelData = await getUserLevelData(client, guild.id, uid);
                const member = await guild.members.fetch(uid).catch(() => null);
                if (!member) continue;

                const res = await syncMemberLevelRole(guild, member, rewards, levelData.level, {
                    reason: 'Level role sync',
                });
                if (res.addedRoleId) summary.rolesReAwarded += 1;
                summary.rolesRemoved += res.removedRoleIds.length;
                summary.errors += res.errors;
            }
        } catch (error) {
            summary.errors += 1;
            logger.warn(`Level role sync failed for guild ${guild.id}:`, error.message);
        }
    }

    return summary;
}
