import { isServerAdmin } from '../../utils/permissionGuard.js';
import { MessageFlags } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { scheduleTask } from '../../utils/taskTimers.js';
import { parseDuration, endSimpleGiveaway, consumeDraft } from '../../commands/Fun/giveaway.js';
import { buildGiveawayCardPayload } from '../../services/giveawayService.js';

export default {
  name: 'giveaway_modal',

  async execute(interaction) {
    const draft = consumeDraft(interaction);
    if (!draft || !isServerAdmin(interaction)) {
      return interaction.reply({ content: 'Draft expired or permission missing. Run /giveaway again.', flags: MessageFlags.Ephemeral });
    }
    const { channelId, minLevel, ageRoleId, rankRoleId, extraRoleId, mentionRoleId, mentionUserId } = draft;

    const prize = interaction.fields.getTextInputValue('prize').trim();
    const durationRaw = interaction.fields.getTextInputValue('duration').trim();
    const winnersRaw = interaction.fields.getTextInputValue('winners').trim();
    let description = '';
    try {
      description = interaction.fields.getTextInputValue('description')?.trim() || '';
    } catch (_) {}

    let durationMs;
    try {
      durationMs = parseDuration(durationRaw);
    } catch (e) {
      return interaction.reply({ content: `❌ ${e.message}`, flags: MessageFlags.Ephemeral });
    }

    const winners = Math.min(20, Math.max(1, parseInt(winnersRaw, 10) || 1));
    const endsAt = Date.now() + durationMs;
    const giveawayId = interaction.id;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const channel =
      interaction.guild.channels.cache.get(channelId) ||
      (await interaction.guild.channels.fetch(channelId).catch(() => null));

    if (!channel?.isTextBased?.()) {
      return interaction.editReply({ content: 'Invalid channel.' });
    }

    const record = {
      id: giveawayId,
      guildId: interaction.guildId,
      channelId: channel.id,
      messageId: null,
      prize,
      description,
      winners,
      winnerCount: winners,
      endsAt,
      hostId: interaction.user.id,
      hostTag: interaction.user.tag || interaction.user.username,
      entrants: [],
      participants: [],
      ended: false,
      isEnded: false,
      paused: false,
      requirements: {
        minLevel: minLevel != null && !Number.isNaN(minLevel) ? minLevel : null,
        ageRoleId: ageRoleId || null,
        rankRoleId: rankRoleId || null,
        extraRoleId: extraRoleId || null,
      },
    };

    const pingParts = [];
    if (mentionRoleId) pingParts.push(`<@&${mentionRoleId}>`);
    if (mentionUserId) pingParts.push(`<@${mentionUserId}>`);

    const payload = buildGiveawayCardPayload(record, {
      mentionLine: pingParts.length ? pingParts.join(' ') : null,
      allowedMentions: {
        roles: mentionRoleId ? [mentionRoleId] : [],
        users: mentionUserId ? [mentionUserId] : [],
      },
    });

    const msg = await channel.send(payload);
    record.messageId = msg.id;

    const client = interaction.client;
    try {
      const created = await client.db.updateAtomic('giveaway:' + giveawayId, current => current ? undefined : record);
      if (!created) throw new Error('Duplicate giveaway');
    } catch (error) {
      await msg.delete().catch(() => {});
      throw error;
    }

    // Longer durations are handled by the scanner without retaining a timer.
    const wait = endsAt - Date.now();
    if (wait <= 2_147_483_647) {
      scheduleTask(client, () => {
        return endSimpleGiveaway(client, giveawayId, true)
          .catch(error => logger.warn('Giveaway timer failed', { code: error.code }));
      }, Math.max(0, wait));
    }

    return interaction.editReply({ content: `✅ Giveaway posted in ${channel}.` });
  },
};
