import { MessageFlags } from 'discord.js';
import { getUserLevelData } from '../../../services/leveling/leveling.js';
import { buildGiveawayCardPayload } from '../../../services/giveawayService.js';
import { isLegacyV2Message } from '../../../utils/componentsV2.js';

export default {
  name: 'gw_enter',
  async execute(interaction, client, args = []) {
    const giveawayId = args[0] || interaction.customId.split(':')[1];
    const key = `giveaway:${giveawayId}`;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const g = await client.db.get(key, null);

    if (!g || g.guildId !== interaction.guildId || g.ended || g.isEnded) {
      return interaction.editReply({
        content: 'This giveaway has ended.',
      });
    }

    if (g.paused) {
      return interaction.editReply({
        content: 'Giveaway paused for editing. Try again shortly.',
      });
    }

    if (Date.now() >= g.endsAt) {
      return interaction.editReply({
        content: 'This giveaway has ended.',
      });
    }

    const member = interaction.member;
    const req = g.requirements || {};

    if (req.minLevel != null) {
      const data = await getUserLevelData(client, interaction.guildId, interaction.user.id);
      if ((data.level || 0) < req.minLevel) {
        return interaction.editReply({
          content: `You need **level ${req.minLevel}+** (you are ${data.level || 0}).`,
        });
      }
    }

    for (const [label, roleId] of [
      ['age range', req.ageRoleId],
      ['rank', req.rankRoleId],
      ['role', req.extraRoleId],
    ]) {
      if (roleId && !member.roles.cache.has(roleId)) {
        return interaction.editReply({
          content: `Missing required ${label}: <@&${roleId}>`,
        });
      }
    }

    let reason = 'This giveaway has ended or is paused.';
    const result = await client.db.updateAtomic(key, current => {
      if (!current || current.paused || current.ended || current.isEnded ||
          current.guildId !== interaction.guildId || Date.now() >= current.endsAt) return;
      const entrants = current.entrants ?? current.participants ?? [];
      if (entrants.includes(interaction.user.id)) {
        reason = 'You are already entered.';
        return;
      }
      entrants.push(interaction.user.id);
      return { ...current, entrants, participants: entrants };
    });

    if (result && interaction.message && typeof interaction.message.edit === 'function' && !isLegacyV2Message(interaction.message)) {
      await interaction.message
        .edit(buildGiveawayCardPayload(result, { edit: true }))
        .catch(() => {});
    }

    return interaction.editReply({
      content: result ? "You're in! (**" + result.entrants.length + "** entries)" : reason,
    });
  },
};
