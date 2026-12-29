import { botConfig } from '../config/bot.js';
import { getGuildConfig } from './config/guildConfig.js';
import {
  getGuildBirthdays,
  setBirthday as dbSetBirthday,
  deleteBirthday as dbDeleteBirthday,
  getMonthName,
  getBirthdayTrackingKey,
} from '../utils/database.js';
import { logger } from '../utils/logger.js';
import { YurisChamberError, ErrorTypes } from '../utils/errorHandler.js';

const AGE_ROLES = ['13-17', '18-23', '24+'];

export function birthdayDate(config = {}, now = new Date()) {
  const timeZone = config.birthdayTimezone ?? config.timezone ?? botConfig.birthday.timezone;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(now);
  return Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}

export function validateBirthday(month, day, year = null, today = birthdayDate()) {
  if (!Number.isInteger(month) || !Number.isInteger(day)) {
    return { isValid: false, error: 'Month and day must be numbers' };
  }
  if (month < 1 || month > 12) {
    return { isValid: false, error: 'Month must be between 1 and 12' };
  }
  if (day < 1 || day > 31) {
    return { isValid: false, error: 'Day must be between 1 and 31' };
  }

  const checkYear = year ?? 2000;
  const date = new Date(checkYear, month - 1, day);
  if (isNaN(date.getTime()) || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return { isValid: false, error: 'Invalid date (check month/day)' };
  }

  if (year != null) {
    if (!Number.isInteger(year) || year < 1950 || ageFromYMD(year, month, day, today) < 13) {
      return { isValid: false, error: 'Year looks invalid (must be 13+)' };
    }
  }

  return { isValid: true };
}

export function ageFromYMD(year, month, day, today = birthdayDate()) {
  const before = today.month < month || (today.month === month && today.day < day);
  return today.year - year - Number(before);
}

export function ageRoleName(age) {
  if (age >= 24) return '24+';
  if (age >= 18) return '18-23';
  if (age >= 13) return '13-17';
  return null;
}

export async function applyAgeRole(member, year, month, day, today = birthdayDate()) {
  if (!year) return null;
  const age = ageFromYMD(year, month, day, today);
  const roleName = ageRoleName(age);
  if (!roleName) return null;

  const guild = member.guild;
  const me = guild.members.me;
  if (!me?.permissions.has('ManageRoles')) return null;

  const role = guild.roles.cache.find((r) => r.name === roleName);
  if (!role || role.position >= me.roles.highest.position) return null;

  const toRemove = member.roles.cache.filter((r) => AGE_ROLES.includes(r.name) && r.id !== role.id);
  if (toRemove.size) await member.roles.remove(toRemove);
  if (!member.roles.cache.has(role.id)) await member.roles.add(role);
  return roleName;
}

export async function setBirthday(client, guildId, userId, month, day, year = null) {
  const today = birthdayDate(await getGuildConfig(client, guildId));
  const validation = validateBirthday(month, day, year, today);
  if (!validation.isValid) {
    throw new YurisChamberError(
      validation.error,
      ErrorTypes.VALIDATION,
      validation.error,
      { userId, guildId },
    );
  }

  const success = await dbSetBirthday(client, guildId, userId, month, day, year);
  if (!success) {
    throw new YurisChamberError(
      'Failed to save birthday',
      ErrorTypes.DATABASE,
      'Failed to set your birthday. Try again later.',
      { userId, guildId },
    );
  }

  return {
    data: {
      today,
      month,
      day,
      year,
      monthName: getMonthName(month),
      age: year ? ageFromYMD(year, month, day, today) : null,
      roleName: year ? ageRoleName(ageFromYMD(year, month, day, today)) : null,
    },
  };
}

export async function getUserBirthday(client, guildId, userId) {
  const birthdays = await getGuildBirthdays(client, guildId);
  const birthdayData = birthdays[userId];
  if (!birthdayData) return null;

  return {
    month: birthdayData.month,
    day: birthdayData.day,
    year: birthdayData.year,
    monthName: getMonthName(birthdayData.month),
  };
}

export async function deleteBirthday(client, guildId, userId) {
  const birthday = await getUserBirthday(client, guildId, userId);
  if (!birthday) return { status: 'not_found' };

  const success = await dbDeleteBirthday(client, guildId, userId);
  if (!success) {
    throw new YurisChamberError(
      'Failed to delete birthday',
      ErrorTypes.DATABASE,
      'Failed to remove your birthday.',
      { userId, guildId },
    );
  }
  return { status: 'removed' };
}

export async function checkBirthdays(client, now = new Date()) {
  for (const [guildId, guild] of client.guilds.cache) {
    try {
      const config = await getGuildConfig(client, guildId);
      const { birthdayChannelId, birthdayRoleId } = config;
      const today = birthdayDate(config, now);
      const date = [today.year, today.month, today.day].join('-');
      const key = getBirthdayTrackingKey(guildId);
      const tracking = await client.db.get(key, { roles: {} });
      tracking.roles ??= {};

      // Only remove roles granted by this job. Retain transient failures for retry.
      for (const [id, grant] of Object.entries(tracking.roles)) {
        if (grant.date === date) continue;
        try {
          const member = await guild.members.fetch(id);
          await member.roles.remove(grant.roleId, 'Birthday has ended');
        } catch (error) {
          if (![10007, 10011].includes(error.code)) {
            logger.warn('Birthday role removal pending', { code: error.code });
            continue;
          }
        }
        delete tracking.roles[id];
        await client.db.set(key, tracking);
      }
      if (today.hour < 6 || tracking.completed === date) continue;
      const birthdays = await getGuildBirthdays(client, guildId);
      const mentions = [];
      for (const [id, data] of Object.entries(birthdays)) {
        if (data.month !== today.month || data.day !== today.day) continue;
        const member = await guild.members.fetch(id).catch(error => {
          if (error.code !== 10007) throw error;
          return null;
        });
        if (!member) continue;
        mentions.push(member.toString());
        if (data.year) {
          await applyAgeRole(member, data.year, data.month, data.day, today)
            .catch(error => logger.warn('Age role update failed', { code: error.code }));
        }
        if (birthdayRoleId && !member.roles.cache.has(birthdayRoleId) &&
            (!tracking.roles[id] || tracking.roles[id].date === date)) {
          tracking.roles[id] = { date, roleId: birthdayRoleId };
          await client.db.set(key, tracking);
          await member.roles.add(birthdayRoleId, 'Happy Birthday');
        }
      }
      if (mentions.length && birthdayChannelId) {
        const channel = await guild.channels.fetch(birthdayChannelId);
        await channel.send({
          embeds: [{
            title: '🎉 Happy Birthday!',
            description: 'Happy birthday to ' + mentions.join(', ') + '! 🎂',
            color: 0xff69b4,
            timestamp: now.toISOString(),
          }],
        });
      }
      tracking.completed = date;
      await client.db.set(key, tracking);
    } catch (error) {
      logger.error('Birthday check failed', { guildId, code: error.code });
    }
  }
}
