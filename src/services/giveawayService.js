// giveawayService.js

import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { YurisChamberError, ErrorTypes } from '../utils/errorHandler.js';
import { getColor, botConfig } from '../config/bot.js';
import { getEndedGiveaways, unwrapReplitData } from '../utils/database.js';
import { checkRateLimit, getRateLimitStatus } from '../utils/rateLimiter.js';
import {
  buildV2Payload,
  createContainer,
  isLegacyV2EditError,
  isLegacyV2Message,
  separator,
  textDisplay,
  truncateText,
} from '../utils/componentsV2.js';
import { randomUUID } from 'node:crypto';

const GIVEAWAY_CONFIG = botConfig.giveaways || {};
const GIVEAWAY_INTERACTION_COOLDOWN = 1000;

function getGiveawayInteractionKey(userId, giveawayId) {
  return `giveaway:${userId}:${giveawayId}`;
}

export function parseDuration(durationString) {
  if (!durationString || typeof durationString !== 'string') {
    throw new YurisChamberError(
      'Invalid duration format provided',
      ErrorTypes.VALIDATION,
      'Please provide a valid duration (e.g., 1h, 30m, 5d, 10s).',
      { durationString },
    );
  }

  const regex = /^(\d+)([hmds])$/i;
  const match = durationString.trim().match(regex);

  if (!match) {
    throw new YurisChamberError(
      `Invalid duration format: ${durationString}`,
      ErrorTypes.VALIDATION,
      'Invalid duration format. Use: 1h, 30m, 5d, 10s (min: 10s, max: 30d)',
      { input: durationString },
    );
  }

  const amount = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();

  if (amount <= 0 || amount > 999) {
    throw new YurisChamberError(
      `Duration amount out of range: ${amount}`,
      ErrorTypes.VALIDATION,
      'Duration amount must be between 1 and 999.',
      { amount, unit },
    );
  }

  let ms = 0;
  switch (unit) {
    case 's':
      ms = amount * 1000;
      break;
    case 'm':
      ms = amount * 60 * 1000;
      break;
    case 'h':
      ms = amount * 60 * 60 * 1000;
      break;
    case 'd':
      ms = amount * 24 * 60 * 60 * 1000;
      break;
    default:
      throw new YurisChamberError(
        `Unknown duration unit: ${unit}`,
        ErrorTypes.VALIDATION,
        'Please use s (seconds), m (minutes), h (hours), or d (days).',
        { unit },
      );
  }

  const maxDuration = GIVEAWAY_CONFIG.maximumDuration ?? 30 * 24 * 60 * 60 * 1000;
  if (ms > maxDuration) {
    throw new YurisChamberError(
      `Duration exceeds maximum: ${ms}ms > ${maxDuration}ms`,
      ErrorTypes.VALIDATION,
      `Maximum duration is ${Math.floor(maxDuration / (24 * 60 * 60 * 1000))} days.`,
      { requestedMs: ms, maxMs: maxDuration },
    );
  }

  const minDuration = GIVEAWAY_CONFIG.minimumDuration ?? 10 * 1000;
  if (ms < minDuration) {
    throw new YurisChamberError(
      `Duration below minimum: ${ms}ms < ${minDuration}ms`,
      ErrorTypes.VALIDATION,
      `Minimum duration is ${Math.ceil(minDuration / 1000)} seconds.`,
      { requestedMs: ms, minMs: minDuration },
    );
  }

  return ms;
}

export function validatePrize(prize) {
  if (!prize || typeof prize !== 'string') {
    throw new YurisChamberError(
      'Prize must be a non-empty string',
      ErrorTypes.VALIDATION,
      'Please provide a valid prize description.',
      { prize },
    );
  }

  const trimmed = prize.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    throw new YurisChamberError(
      `Prize length out of range: ${trimmed.length}`,
      ErrorTypes.VALIDATION,
      'Prize must be between 1 and 256 characters.',
      { length: trimmed.length },
    );
  }

  return trimmed;
}

export function validateWinnerCount(winnerCount) {
  const minimumWinners = GIVEAWAY_CONFIG.minimumWinners ?? 1;
  const maximumWinners = GIVEAWAY_CONFIG.maximumWinners ?? 10;

  if (!Number.isInteger(winnerCount) || winnerCount < minimumWinners || winnerCount > maximumWinners) {
    throw new YurisChamberError(
      `Invalid winner count: ${winnerCount}`,
      ErrorTypes.VALIDATION,
      `Winner count must be between ${minimumWinners} and ${maximumWinners}.`,
      { winnerCount, minimumWinners, maximumWinners },
    );
  }
}

export function buildGiveawayCardPayload(record, {
  ended = false,
  edit = false,
  mentionLine = null,
  allowedMentions,
} = {}) {
  const isEnded = Boolean(ended || record.ended || record.isEnded);
  const winnersCount = Number(record.winnerCount ?? record.winners ?? 1) || 1;
  const entrants = [...new Set([...(record.entrants ?? []), ...(record.participants ?? [])])];
  const entryCount = Number.isFinite(record.participantCount) && isEnded
    ? record.participantCount
    : entrants.length;
  const winnerIds = Array.isArray(record.winnerIds) ? record.winnerIds : [];
  const winnerMentions = winnerIds.length > 0
    ? winnerIds.map((id) => `<@${id}>`).join(', ')
    : 'No valid entries';

  const endTimestamp = record.endsAt ?? record.endTime ?? Date.now();
  const endUnix = Math.floor(endTimestamp / 1000);
  const hostDisplay = record.hostId ? `<@${record.hostId}>` : (record.hostTag || 'Staff');

  const req = record.requirements || {};
  const reqLines = [];
  if (req.minLevel != null && !Number.isNaN(req.minLevel)) reqLines.push(`📈 Level **${req.minLevel}+**`);
  if (req.ageRoleId) reqLines.push(`🎂 Age <@&${req.ageRoleId}>`);
  if (req.rankRoleId) reqLines.push(`🎮 Rank <@&${req.rankRoleId}>`);
  if (req.extraRoleId) reqLines.push(`🎭 Role <@&${req.extraRoleId}>`);

  const parts = [];
  if (!isEnded && mentionLine) {
    parts.push(textDisplay(mentionLine, 200));
  }

  parts.push(
    textDisplay(
      `### ${isEnded ? '🏆 Giveaway Ended' : '🎁 GIVEAWAY'} · ${truncateText(record.prize, 200)}` +
        (record.description ? `\n${truncateText(record.description, 600)}` : ''),
      900,
    ),
    separator(),
  );

  const metaLines = [
    `👤 **Hosted by:** ${hostDisplay}`,
    `🏆 **Winners:** **${winnersCount}**  ·  🎟️ **Entries:** **${entryCount}**`,
  ];

  if (isEnded) {
    metaLines.push(`🎉 **Winner${winnerIds.length === 1 ? '' : 's'}:** ${winnerMentions}`);
  } else {
    metaLines.push(`⏱️ **Ends:** <t:${endUnix}:R> (<t:${endUnix}:f>)`);
  }

  parts.push(textDisplay(metaLines.join('\n'), 800));

  if (reqLines.length > 0) {
    parts.push(textDisplay(`**Requirements**\n${reqLines.join('\n')}`, 400));
  }

  parts.push(separator());

  if (!isEnded && record.id) {
    const enterLabel = entryCount > 0 ? `Enter (${entryCount})` : 'Enter';
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`gw_enter:${record.id}`)
        .setLabel(truncateText(enterLabel, 45))
        .setEmoji('🎉')
        .setStyle(ButtonStyle.Primary),
    );
    parts.push(row);
  }

  parts.push(
    textDisplay(
      isEnded
        ? `-# BANORANT CAFE Giveaways · Closed with ${entryCount} entr${entryCount === 1 ? 'y' : 'ies'}`
        : '-# BANORANT CAFE Giveaways · Click Enter to join',
      160,
    ),
  );

  const accentColor = isEnded
    ? (winnerIds.length > 0 ? 'success' : 'muted')
    : 'giveaway';

  const container = createContainer({
    accentColor,
    components: parts,
  });

  return buildV2Payload(container, {
    edit,
    allowedMentions: allowedMentions ?? { parse: [] },
  });
}

export function buildGiveawayWinnerPayload(record) {
  const winners = Array.isArray(record.winnerIds) ? record.winnerIds : [];
  const mentions = winners.map((id) => `<@${id}>`).join(', ');
  const entryCount = Number.isFinite(record.participantCount)
    ? record.participantCount
    : (record.entrants?.length ?? record.participants?.length ?? 0);

  const body = winners.length > 0
    ? `### 🎉 Giveaway Winner${winners.length === 1 ? '' : 's'}!\nCongratulations ${mentions}! You won **${truncateText(record.prize, 200)}**!`
    : `### 🎁 Giveaway Ended\nGiveaway **${truncateText(record.prize, 200)}** ended with no valid entries.`;

  const container = createContainer({
    accentColor: winners.length > 0 ? 'giveaway' : 'muted',
    components: [
      textDisplay(body, 1000),
      textDisplay(`-# ${entryCount} total entr${entryCount === 1 ? 'y' : 'ies'} · BANORANT CAFE Giveaways`, 160),
    ],
  });

  return buildV2Payload(container, {
    allowedMentions: { users: winners },
    nonce: record.messageId,
    enforceNonce: true,
  });
}

export function buildLegacyEndedGiveawayPayload(record) {
  const winners = Array.isArray(record.winnerIds) ? record.winnerIds : [];
  const mentions = winners.map((id) => '<@' + id + '>').join(', ');
  const embed = new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle('🎉 Giveaway ended')
    .setDescription(
      '**Prize:** ' + record.prize +
      '\n**Winners:** ' + (mentions || 'No valid entries') +
      '\n**Entries:** ' + record.participantCount,
    );
  return { embeds: [embed], components: [] };
}

export function createGiveawayEmbed(giveaway, status, winners = []) {
  try {
    const statusEmoji = status === 'ended' ? '🎉' : status === 'reroll' ? '🔄' : '🎉';
    const isEnded = status === 'ended' || status === 'reroll';
    const color = isEnded ? getColor('giveaway.ended') : getColor('giveaway.active');

    const embed = new EmbedBuilder()
      .setTitle(`${statusEmoji} ${giveaway.prize}`)
      .setDescription('React with the button below to enter!')
      .setColor(color)
      .addFields(
        { name: '👤 Hosted by', value: `<@${giveaway.hostId}>`, inline: true },
        { name: '🏆 Winners', value: giveaway.winnerCount.toString(), inline: true },
        { name: '👥 Entries', value: giveaway.participants?.length?.toString() || '0', inline: true },
      );

    if (isEnded) {
      const winnerDisplay = winners.length > 0
        ? winners.map((id) => `<@${id}>`).join(', ')
        : 'No valid entries';
      embed.addFields({ name: '🎯 Winners', value: winnerDisplay, inline: false });
    } else {
      const endTime = giveaway.endsAt || giveaway.endTime;
      embed.addFields({ name: '⏰ Ends', value: `<t:${Math.floor(endTime / 1000)}:R>`, inline: false });
    }

    embed.setTimestamp();

    return embed;
  } catch (error) {
    logger.error('Error creating giveaway embed:', error);
    throw new YurisChamberError(
      'Failed to create giveaway embed',
      ErrorTypes.UNKNOWN,
      'An internal error occurred while formatting the giveaway.',
      { error: error.message },
    );
  }
}

export function createGiveawayButtons(ended = false) {
  try {
    const row = new ActionRowBuilder();

    if (ended) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId('giveaway_reroll')
          .setLabel('🎲 Reroll')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(false),
        new ButtonBuilder()
          .setCustomId('giveaway_view')
          .setLabel('👁️ View Winners')
          .setStyle(ButtonStyle.Primary)
          .setDisabled(false),
      );
    } else {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId('giveaway_join')
          .setLabel('🎉 Join')
          .setStyle(ButtonStyle.Primary)
          .setDisabled(false),
        new ButtonBuilder()
          .setCustomId('giveaway_end')
          .setLabel('🛑 End')
          .setStyle(ButtonStyle.Danger)
          .setDisabled(false),
      );
    }

    return row;
  } catch (error) {
    logger.error('Error creating giveaway buttons:', error);
    throw new YurisChamberError(
      'Failed to create giveaway buttons',
      ErrorTypes.UNKNOWN,
      'An internal error occurred while creating interactive buttons.',
      { error: error.message },
    );
  }
}

export function selectWinners(participants, winnerCount) {
  if (!Array.isArray(participants) || participants.length === 0) {
    return [];
  }

  const uniqueParticipants = [...new Set(participants)];

  if (!Number.isInteger(winnerCount) || winnerCount < 1) {
    throw new YurisChamberError(
      'Invalid winner count for selection',
      ErrorTypes.VALIDATION,
      'Winner count must be at least 1.',
      { winnerCount },
    );
  }

  const requested = Math.min(winnerCount, uniqueParticipants.length);

  try {
    const shuffled = [...uniqueParticipants];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled.slice(0, requested);
  } catch (error) {
    logger.error('Error selecting winners:', error);
    throw new YurisChamberError(
      'Failed to select winners',
      ErrorTypes.UNKNOWN,
      'An error occurred while selecting winners.',
      { error: error.message, participantCount: participants.length },
    );
  }
}

export function isUserRateLimited(userId, giveawayId) {
  const status = getRateLimitStatus(
    getGiveawayInteractionKey(userId, giveawayId),
    GIVEAWAY_INTERACTION_COOLDOWN,
  );
  return status.attempts >= 1 && status.remaining > 0;
}

export async function recordUserInteraction(userId, giveawayId) {
  await checkRateLimit(
    getGiveawayInteractionKey(userId, giveawayId),
    1,
    GIVEAWAY_INTERACTION_COOLDOWN,
  );
}

export async function endGiveaway(client, giveaway, guildId, endedBy) {
  if (!guildId || !giveaway?.messageId) throw new Error('Missing guild or giveaway message');
  const key = 'guild:' + guildId + ':giveaways';
  const record = await closeGiveaway(client, key, giveaway.messageId, false, endedBy);
  if (!record) return null;
  return { giveaway: record, winners: record.winnerIds, participantCount: record.participantCount };
}

// Both storage shapes use the same conditional claim. Old guild records are
// updated inside the enclosing document so concurrent changes survive.
function updateRecord(client, key, messageId, transform) {
  if (!messageId) return client.db.updateAtomic(key, transform);
  return client.db.updateAtomic(key, raw => {
    const records = unwrapReplitData(raw);
    const entry = Object.entries(records ?? {}).find(([, g]) => g.messageId === messageId);
    if (!entry) return;
    const next = transform(entry[1]);
    if (!next) return;
    records[entry[0]] = next;
    return records;
  }).then(records => Object.values(records ?? {}).find(g => g.messageId === messageId));
}

export function endSimpleGiveaway(client, giveawayId, scheduled = false) {
  const key = giveawayId.startsWith('giveaway:') ? giveawayId : 'giveaway:' + giveawayId;
  return Mutex.runExclusive(key, () => closeGiveaway(client, key, null, scheduled));
}

export function refreshGiveawayEntries(client, key, message) {
  // A queued entry edit must never restore the Enter button after closure.
  return Mutex.runExclusive(key, async () => {
    const current = await client.db.get(key);
    if (!current || current.ended || current.isEnded || current.paused) return;
    await message.edit(buildGiveawayCardPayload(current, { edit: true }));
  });
}

async function closeGiveaway(client, key, messageId, scheduled, endedBy = null) {
  const claim = randomUUID();
  const update = transform => updateRecord(client, key, messageId, transform);
  const record = await update(g => {
    if (!g || g.paused || g.claimUntil > Date.now()) return;
    if ((g.ended || g.isEnded) && !g.deliveryPending) return;
    if (scheduled && !g.deliveryPending && (g.endsAt ?? g.endTime) > Date.now()) return;
    const entrants = [...new Set([...(g.entrants ?? []), ...(g.participants ?? [])])];
    return {
      ...g, ended: true, isEnded: true, endedBy: g.endedBy ?? endedBy, endedAt: g.endedAt ?? new Date().toISOString(),
      winnerIds: g.deliveryPending && Array.isArray(g.winnerIds)
        ? g.winnerIds : selectWinners(entrants, g.winnerCount ?? g.winners ?? 1),
      participantCount: entrants.length, deliveryPending: true,
      claim, claimUntil: Date.now() + 5 * 60_000,
    };
  });
  if (!record) return null;

  try {
    const channel = await client.channels.fetch(record.channelId);
    try {
      const message = await channel.messages.fetch(record.messageId);
      if (isLegacyV2Message(message)) {
        await message.edit(buildLegacyEndedGiveawayPayload(record));
      } else {
        try {
          await message.edit(buildGiveawayCardPayload(record, { ended: true, edit: true }));
        } catch (v2Error) {
          if (!isLegacyV2EditError(v2Error, message)) throw v2Error;
          await message.edit(buildLegacyEndedGiveawayPayload(record));
        }
      }
    } catch (error) {
      if (error.code !== 10008) throw error;
    }

    const sent = await channel.send(buildGiveawayWinnerPayload(record));
    return await update(current => current?.claim === claim ? {
      ...current, winnerMessageId: sent.id, deliveryPending: false, claim: null, claimUntil: 0,
    } : undefined);
  } catch (error) {
    await update(current => current?.claim === claim ?
      { ...current, claim: null, claimUntil: 0 } : undefined);
    throw error;
  }
}

export async function checkGiveaways(client) {
  const keys = await client.db.list('giveaway:');
  for (const key of keys) {
    if (key.split(':').length !== 2) continue;
    try {
      const g = await client.db.get(key);
      if (g?.deliveryPending || (g && !g.ended && !g.isEnded && g.endsAt <= Date.now())) {
        await endSimpleGiveaway(client, key, true);
      }
    } catch (error) {
      logger.warn('Giveaway close pending', { code: error.code });
    }
  }
  for (const row of await getEndedGiveaways(client)) {
    try {
      await closeGiveaway(client, 'guild:' + row.guild_id + ':giveaways', row.message_id, true);
    } catch (error) {
      logger.warn('Guild giveaway close pending', { code: error.code });
    }
  }
}
