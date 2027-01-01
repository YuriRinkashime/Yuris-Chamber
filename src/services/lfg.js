import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { logger } from '../utils/logger.js';
import {
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
  truncateText,
} from '../utils/componentsV2.js';

export const PARTY_LIMIT = 500;
export const PARTY_TTL = 30 * 60_000;
export const LFG_MODES = [
  'Competitive',
  'Unrated',
  'Swiftplay',
  'Premier',
  'Custom/Scrim',
  'Other Games',
];

export function isRankedChannel(name) {
  return /(?:^|[^a-z])(?:ranked|comp(?:etitive)?)(?:[^a-z]|$)/i.test(name);
}

export function inferLfgMode(channelName) {
  const name = String(channelName || '').toLowerCase();
  if (isRankedChannel(name)) return 'Competitive';
  if (name.includes('unrated') || name.includes('unranked')) return 'Unrated';
  if (name.includes('swift')) return 'Swiftplay';
  if (name.includes('custom') || name.includes('scrim')) return 'Custom/Scrim';
  if (name.includes('other')) return 'Other Games';
  return 'Competitive';
}

const actions = [
  ['join', 'Join', ButtonStyle.Success],
  ['leave', 'Leave', ButtonStyle.Secondary],
  ['ping', 'Ping Party', ButtonStyle.Primary],
  ['close', 'Close', ButtonStyle.Danger],
];

export function partyCard(party, status, { edit = false } = {}) {
  const remaining = Math.max(0, party.capacity - party.members.length);
  const state = status ?? (remaining ? `${remaining} open` : 'Full');

  const slotLines = [];
  for (let i = 0; i < party.capacity; i++) {
    const memberId = party.members[i];
    if (memberId) {
      const tag = memberId === party.leader ? ' *(Leader)*' : '';
      slotLines.push(`\`${i + 1}.\` <@${memberId}>${tag}`);
    } else if (!status) {
      slotLines.push(`\`${i + 1}.\` _Open slot_`);
    }
  }

  const rosterParts = [
    `**Party Roster · ${party.members.length}/${party.capacity}**`,
    ...slotLines,
  ];
  if (party.note) {
    rosterParts.push(`> ${truncateText(party.note, 300)}`);
  }
  rosterParts.push(
    status
      ? `-# Status: ${status}`
      : `-# Expires <t:${Math.floor(party.expiresAt / 1000)}:R>`,
  );

  const titleParts = [party.mode, party.region, state].filter(Boolean);
  const hasRankRange = Boolean(party.minRank && party.maxRank);
  const metaLine = hasRankRange
    ? `**Rank:** ${party.minRank} – ${party.maxRank} · **Leader:** <@${party.leader}>`
    : party.mode === 'Other Games'
      ? `**Leader:** <@${party.leader}>`
      : `**Rank:** Any · **Leader:** <@${party.leader}>`;

  const voice = party.voiceChannelId ? '\n**Voice** <#' + party.voiceChannelId + '>' : '';
  const containerParts = [
    textDisplay(
      `### ${titleParts.join(' · ')}\n${metaLine}${voice}`,
      400,
    ),
    separator(),
    textDisplay(rosterParts.join('\n'), 2000),
  ];

  if (!status) {
    const row = new ActionRowBuilder();
    for (const [action, label, style] of actions) {
      const id = `lfg:${action}:${party.id}`;
      if (id.length > 100 || label.length > 45) throw new Error('Invalid LFG button');
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(id)
          .setLabel(label)
          .setStyle(style)
          .setDisabled(action === 'join' && !remaining),
      );
    }
    containerParts.push(separator(), row);
  }

  const container = createContainer({
    accentColor: status ? 'muted' : 'valorant',
    components: containerParts,
  });

  return buildV2Payload(container, {
    edit,
    allowedMentions: { parse: [] },
  });
}

export async function sweepParties(client, now = Date.now()) {
  const expired = [];
  for (const party of client.lfgParties?.values() ?? []) {
    if (party.expiresAt > now || party.busy) continue;
    client.lfgParties.delete(party.id);
    expired.push(party);
  }
  // Interaction tokens expire before the party. Edit the public message as the bot.
  for (const party of expired) {
    try {
      const channel = client.channels?.cache.get(party.channelId) ?? await client.channels?.fetch?.(party.channelId);
      await channel?.messages.edit(party.messageId, partyCard(party, 'Expired', { edit: true }));
    } catch (error) {
      logger.debug(`Cannot retire LFG card ${party.id}: ${error.message}`);
    }
  }
}
