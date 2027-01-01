import { InteractionContextType, SlashCommandBuilder, MessageFlags } from 'discord.js';
import { choices, RANKS } from '../../config/valorant.js';
import { applyRankRoles, rankRoleFeedback } from '../../services/rankRoles.js';
import { Mutex } from '../../utils/mutex.js';

const COOLDOWN_MS = 24 * 60 * 60 * 1000;

export default {
  data: new SlashCommandBuilder()
    .setName('rankupdate')
    .setDescription('Change your Valorant rank (24 hour cooldown)')
    .setContexts(InteractionContextType.Guild)
    .addStringOption(opt => opt.setName('rank').setDescription('Your new rank')
      .setRequired(true).addChoices(...choices(RANKS))),

  async execute(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { db } = interaction.client;
    const rank = interaction.options.getString('rank', true);
    const key = `rankupdate:${interaction.user.id}`;
    const content = await Mutex.runExclusive(key, async () => {
      const lastUsed = await db.get(key);
      const remaining = Number(lastUsed) + COOLDOWN_MS - Date.now();
      if (lastUsed && remaining > 0) {
        return `You can change your rank again in **${Math.ceil(remaining / 3_600_000)} hour(s)**.`;
      }
      const outcome = await applyRankRoles(interaction, rank);
      if (outcome.ok) await db.set(key, Date.now());
      return `**${rank}** · ${rankRoleFeedback(outcome)}`;
    });
    return interaction.editReply({ content, allowedMentions: { parse: [] } });
  },
};
