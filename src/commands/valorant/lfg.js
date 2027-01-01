import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { choices, RANKS } from '../../config/valorant.js';
import { getLinkedRank } from '../../services/rankLinkService.js';
import { rankTier } from '../../services/rankRoles.js';
import {
  LFG_MODES,
  PARTY_LIMIT,
  PARTY_TTL,
  inferLfgMode,
  isRankedChannel,
  partyCard,
} from '../../services/lfg.js';

const optionalSelect = (name, description, values) => (o) =>
  o.setName(name).setDescription(description).setRequired(false).addChoices(...choices(values));

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('lfg')
    .setDescription('Find teammates for VALORANT or other games for 30 minutes')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((o) =>
      o
        .setName('slots')
        .setDescription('Additional players needed')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(4),
    )
    .addStringOption(
      optionalSelect('mode', 'Game mode (auto-detected from channel if omitted)', LFG_MODES),
    )
    .addStringOption(optionalSelect('min_rank', 'Lowest requested rank (optional)', RANKS))
    .addStringOption(optionalSelect('max_rank', 'Highest requested rank (optional)', RANKS))
    .addStringOption(
      optionalSelect('region', 'Preferred region (optional)', ['SG', 'HK', 'Tokyo', 'Any APAC']),
    )
    .addStringOption((o) =>
      o
        .setName('note')
        .setDescription('Anything teammates should know? (e.g. game name, mic)')
        .setMaxLength(300),
    ),

  async execute(interaction) {
    const { client, options, guildId, channelId, channel, id, user } = interaction;
    const deny = content => interaction.deferred
      ? interaction.editReply({ content })
      : interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!guildId) return deny('Use this command in a server.');

    const slots = options.getInteger('slots', true);
    if (!Number.isInteger(slots) || slots < 1 || slots > 4) return deny('Choose 1–4 open slots.');

    const mode = options.getString('mode') || inferLfgMode(channel?.name);
    let rawMin = options.getString('min_rank');
    const rawMax = options.getString('max_rank');

    if (client.db && !rawMin && mode === 'Competitive' && isRankedChannel(channel?.name)) {
      await interaction.deferReply();
      const saved = await getLinkedRank(client, guildId, user.id);
      const tier = rankTier(saved?.lastRank);
      if (RANKS.includes(tier) && (!rawMax || RANKS.indexOf(tier) <= RANKS.indexOf(rawMax))) rawMin = tier;
    }

    let minRank = null;
    let maxRank = null;
    if (rawMin || rawMax) {
      minRank = rawMin ?? 'Unranked';
      maxRank = rawMax ?? 'Radiant';
      if (!RANKS.includes(minRank) || !RANKS.includes(maxRank) || RANKS.indexOf(minRank) > RANKS.indexOf(maxRank)) {
        return deny('Choose a valid rank range, lowest rank first.');
      }
    }

    const region = options.getString('region') || (mode === 'Other Games' ? null : 'Any APAC');

    const parties = (client.lfgParties ??= new Map());
    if (parties.size >= PARTY_LIMIT) return deny('The party list is full. Try again in a few minutes.');

    const party = {
      id,
      guildId,
      channelId,
      leader: user.id,
      voiceChannelId: interaction.member?.voice?.channelId ?? interaction.member?.voice?.channel?.id,
      members: [user.id],
      capacity: slots + 1,
      mode,
      region,
      minRank,
      maxRank,
      note: options.getString('note')?.trim(),
      expiresAt: Date.now() + PARTY_TTL,
      busy: true,
    };

    parties.set(id, party);
    try {
      const message = interaction.deferred
        ? await interaction.editReply(partyCard(party, null, { edit: true }))
        : (await interaction.reply({ ...partyCard(party), withResponse: true })).resource.message;
      party.messageId = message.id;
      party.busy = false;
    } catch (error) {
      parties.delete(id);
      throw error;
    }
  },
};
