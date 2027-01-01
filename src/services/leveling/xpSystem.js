// xpSystem.js

import { escapeMarkdown } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { getLevelingConfig, getXpForLevel, getUserLevelData, normalizeLevelData } from './leveling.js';
import { logEvent, EVENT_TYPES } from '../loggingService.js';
import { formatLogLine } from '../../utils/logging/logEmbeds.js';
import { getUserLevelKey } from '../../utils/database/keys.js';
import { Mutex } from '../../utils/mutex.js';
import { wrapServiceBoundary } from '../../utils/errorHandler.js';
import {
  buildV2Payload,
  createContainer,
  renderProgressBar,
  safeThumbnailSection,
  separator,
  textDisplay,
  truncateText,
} from '../../utils/componentsV2.js';

/**
 * Award XP to a member. Returns null when XP is skipped (disabled/invalid amount).
 * Throws on storage or unexpected failures.
 */
export const addXp = wrapServiceBoundary(async function addXp(client, guild, member, xpToAdd) {
  const lockKey = `leveling:${guild.id}:${member.user.id}`;
  return await Mutex.runExclusive(lockKey, async () => {
    if (!Number.isFinite(xpToAdd) || xpToAdd <= 0) {
      return null;
    }

    const config = await getLevelingConfig(client, guild.id);

    if (!config.enabled) {
      return null;
    }

    const key = getUserLevelKey(guild.id, member.user.id);
    const prior = await getUserLevelData(client, guild.id, member.user.id);
    const now = Date.now();
    const coolingDown = data => data.lastMessage && now - data.lastMessage < (config.xpCooldown ?? 60) * 1000;
    if (coolingDown(prior)) return null;

    let initialLevel;
    const levelData = await client.db.updateAtomic(key, current => {
      // Re-evaluate on every revision conflict, including cross-process awards.
      const data = normalizeLevelData(current ?? {});
      if (coolingDown(data)) return;
      initialLevel = data.level;
      data.xp += xpToAdd;
      data.totalXp += xpToAdd;
      data.lastMessage = now;
      while (data.level < 1000 && data.xp >= getXpForLevel(data.level)) {
        data.xp -= getXpForLevel(data.level);
        data.level++;
      }
      return data;
    });
    if (!levelData) return null;
    const didLevelUp = levelData.level > initialLevel;
    if (didLevelUp) {
      const unlockedRoleIds = [];
      for (let level = initialLevel + 1; level <= levelData.level; level++) {
        const role = config.roleRewards?.[level];
        if (role) {
          const awarded = await awardRoleReward(guild, member, role, level);
          if (awarded) unlockedRoleIds.push(role);
        }
      }
      if (config.announceLevelUp) {
        await sendLevelUpAnnouncement(guild, member, levelData, config, unlockedRoleIds);
      }

      try {
        await logEvent({
          client,
          guildId: guild.id,
          eventType: EVENT_TYPES.LEVELING_LEVELUP,
          data: {
            title: 'Level Up',
            lines: [
              formatLogLine('Member', `${member.user.tag} (\`${member.user.id}\`)`),
              formatLogLine('New Level', levelData.level.toString()),
              formatLogLine('Levels Gained', (levelData.level - initialLevel).toString()),
              formatLogLine('Total XP', levelData.totalXp.toString()),
            ],
            userId: member.user.id,
          },
        });
      } catch (logError) {
        logger.debug('Failed to log leveling event:', logError.message);
      }
    }

    return {
      level: levelData.level,
      xp: levelData.xp,
      totalXp: levelData.totalXp,
      xpNeeded: getXpForLevel(Math.min(1000, levelData.level + 1)),
      leveledUp: didLevelUp,
    };
  });
}, {
  service: 'xpSystem',
  operation: 'addXp',
  userMessage: 'Failed to award XP. Please try again.',
});

async function awardRoleReward(guild, member, roleId, level) {
  try {
    const role = guild.roles.cache.get(roleId);

    if (!role) {
      logger.warn(`Role ${roleId} not found for level ${level} reward in guild ${guild.id}`);
      return false;
    }

    if (member.roles.cache.has(roleId)) {
      return true;
    }

    await member.roles.add(role, `Level ${level} reward`);
    logger.info(`✅ Awarded role ${role.name} to ${member.user.tag} for reaching level ${level}`);
    return true;
  } catch (error) {
    logger.error(`Failed to award role reward to ${member.user.id}:`, error);
    return false;
  }
}

export function buildLevelUpPayload({ guild, member, levelData, config = {}, unlockedRoleIds = [] }) {
  const user = member?.user;
  const displayName = escapeMarkdown(
    truncateText(member?.displayName ?? user?.globalName ?? user?.username ?? 'Member', 80),
  );
  const avatarUrl = member?.displayAvatarURL?.({ size: 256 }) ?? user?.displayAvatarURL?.({ size: 256 });
  const level = Number(levelData?.level ?? 0);
  const xp = Math.max(0, Number(levelData?.xp ?? 0));
  const totalXp = Math.max(0, Number(levelData?.totalXp ?? 0));
  const goal = getXpForLevel(Math.min(1000, level));
  const remaining = Math.max(0, goal - xp);
  const bar = renderProgressBar(xp, goal, 12);

  const memberMention = typeof member?.toString === 'function' && member.toString() !== '[object Object]'
    ? member.toString()
    : (user?.id ? `<@${user.id}>` : displayName);

  const rawTemplate = config?.levelUpMessage || '{user} leveled up to **Level {level}**!';
  const headline = String(rawTemplate)
    .replace(/{user}/g, memberMention)
    .replace(/{level}/g, String(level))
    .replace(/{xp}/g, String(xp))
    .replace(/{xpNeeded}/g, String(goal));

  const bodyLines = [
    `**Level ${level}** · Next level in **${remaining.toLocaleString('en-US')} XP**`,
    `\`${bar}\` **${xp.toLocaleString('en-US')} / ${goal.toLocaleString('en-US')} XP**`,
  ];

  if (unlockedRoleIds.length > 0) {
    bodyLines.push(`🏆 **Role Reward Unlocked:** ${unlockedRoleIds.map((id) => `<@&${id}>`).join(', ')}`);
  }

  const container = createContainer({
    accentColor: unlockedRoleIds.length > 0 ? 'success' : 'valorant',
    components: [
      safeThumbnailSection(
        [
          `### ⬆️ Level Up! · ${displayName}`,
          truncateText(headline, 500),
        ],
        avatarUrl,
        displayName,
      ),
      separator(),
      textDisplay(bodyLines.join('\n'), 600),
      textDisplay(
        `-# Total XP: ${totalXp.toLocaleString('en-US')} · ${truncateText(guild?.name || 'BANORANT CAFE', 80)}`,
        180,
      ),
    ],
  });

  return buildV2Payload(container, {
    allowedMentions: user?.id ? { users: [user.id], roles: [] } : { parse: [] },
  });
}

async function sendLevelUpAnnouncement(guild, member, levelData, config, unlockedRoleIds = []) {
  try {
    const levelUpChannel = config.levelUpChannel
      ? guild.channels.cache.get(config.levelUpChannel)
      : guild.systemChannel;

    if (!levelUpChannel || !levelUpChannel.isTextBased()) {
      return;
    }

    const permissions = levelUpChannel.permissionsFor(guild.members.me);
    if (!permissions || !permissions.has('SendMessages')) {
      logger.warn(`Missing permissions to send levelup message in ${levelUpChannel.id}`);
      return;
    }

    const payload = buildLevelUpPayload({
      guild,
      member,
      levelData,
      config,
      unlockedRoleIds,
    });

    await levelUpChannel.send(payload).catch(error => {
      logger.error(`Failed to send level up message in channel ${levelUpChannel.id}:`, error);
    });
  } catch (error) {
    logger.error('Error sending level up announcement:', error);
  }
}
