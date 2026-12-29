import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { logger } from '../utils/logger.js';

export const PARTY_LIMIT = 500;
export const PARTY_TTL = 30 * 60_000;

const actions = [
  ['join', 'Join', ButtonStyle.Success],
  ['leave', 'Leave', ButtonStyle.Secondary],
  ['ping', 'Ping Party', ButtonStyle.Primary],
  ['close', 'Close', ButtonStyle.Danger],
];

export function partyCard(party, status) {
  const remaining = party.capacity - party.members.length;
  const state = status ?? (remaining ? `${remaining} open` : 'Full');
  const embed = new EmbedBuilder()
    .setColor(status ? 0x808080 : 0xff4655)
    .setTitle(`${party.mode} · ${party.region} · ${state}`)
    .setDescription(`**${party.minRank} – ${party.maxRank}**\nLeader <@${party.leader}>`)
    .addFields({
      name: `Party · ${party.members.length}/${party.capacity}`,
      value: party.members.map(id => `<@${id}>`).join(' '),
    });
  if (party.note) embed.addFields({ name: 'Note', value: `> ${party.note}` });
  const components = [];
  if (!status) {
    embed.addFields({ name: 'Expires', value: `<t:${Math.floor(party.expiresAt / 1000)}:R>` });
    const row = new ActionRowBuilder();
    for (const [action, label, style] of actions) {
      const id = `lfg:${action}:${party.id}`;
      if (id.length > 100 || label.length > 45) throw new Error('Invalid LFG button');
      row.addComponents(new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style)
        .setDisabled(action === 'join' && !remaining));
    }
    components.push(row.toJSON());
  }
  return { embeds: [embed], components, allowedMentions: { parse: [] } };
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
      const channel = client.channels?.cache.get(party.channelId);
      await channel?.messages.edit(party.messageId, partyCard(party, 'Expired'));
    } catch (error) {
      logger.debug(`Cannot retire LFG card ${party.id}: ${error.message}`);
    }
  }
}
