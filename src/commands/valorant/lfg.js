import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { choices, RANKS } from '../../config/valorant.js';
import { PARTY_LIMIT, PARTY_TTL, partyCard } from '../../services/lfg.js';

const select = (name, description, values) => o => o.setName(name).setDescription(description)
  .setRequired(true).addChoices(...choices(values));

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('lfg').setDescription('Find VALORANT teammates for the next 30 minutes')
    .setContexts(InteractionContextType.Guild)
    .addStringOption(select('mode', 'Game mode', ['Competitive', 'Unrated', 'Swiftplay', 'Premier', 'Custom/Scrim']))
    .addIntegerOption(o => o.setName('slots').setDescription('Additional players needed')
      .setRequired(true).setMinValue(1).setMaxValue(4))
    .addStringOption(select('min_rank', 'Lowest requested rank', RANKS))
    .addStringOption(select('max_rank', 'Highest requested rank', RANKS))
    .addStringOption(select('region', 'Preferred region', ['SG', 'HK', 'Tokyo', 'Any APAC']))
    .addStringOption(o => o.setName('note').setDescription('Anything teammates should know?').setMaxLength(300)),

  async execute(interaction) {
    const { client, options, guildId, channelId, id, user } = interaction;
    const deny = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!guildId) return deny('Use this command in a server.');
    const slots = options.getInteger('slots', true);
    const minRank = options.getString('min_rank', true);
    const maxRank = options.getString('max_rank', true);
    if (!Number.isInteger(slots) || slots < 1 || slots > 4) return deny('Choose 1–4 open slots.');
    if (!RANKS.includes(minRank) || RANKS.indexOf(minRank) > RANKS.indexOf(maxRank)) {
      return deny('Choose a valid rank range, lowest rank first.');
    }
    const parties = client.lfgParties ??= new Map();
    if (parties.size >= PARTY_LIMIT) return deny('The party list is full. Try again in a few minutes.');
    const party = {
      id, guildId, channelId, leader: user.id, members: [user.id], capacity: slots + 1,
      mode: options.getString('mode', true), region: options.getString('region', true),
      minRank, maxRank, note: options.getString('note')?.trim(), expiresAt: Date.now() + PARTY_TTL,
      busy: true,
    };
    parties.set(id, party);
    try {
      const response = await interaction.reply({ ...partyCard(party), withResponse: true });
      party.messageId = response.resource.message.id;
      party.busy = false;
    } catch (error) {
      parties.delete(id);
      throw error;
    }
  },
};
