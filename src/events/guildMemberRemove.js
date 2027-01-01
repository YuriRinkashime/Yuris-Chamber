import { Events, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { getColor } from '../config/bot.js';
import { getWelcomeConfig } from '../utils/database.js';
import { formatWelcomeMessage } from '../utils/welcome.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.GuildMemberRemove,
  once: false,

  async execute(member) {
    if (member.user?.bot) return;
    try {
      const { guild, user } = member;
      if (!guild || !user) return;

      const welcomeConfig = await getWelcomeConfig(member.client, guild.id);
      if (!welcomeConfig?.goodbyeEnabled) return;

      const goodbyeChannelId = welcomeConfig?.goodbyeChannelId;
      if (!goodbyeChannelId) return;

      let channel = guild.channels.cache.get(goodbyeChannelId);
      if (!channel) channel = await guild.channels.fetch(goodbyeChannelId).catch(() => null);
      if (!channel?.isTextBased?.()) return;

      const me = guild.members.me;
      const permissions = me ? channel.permissionsFor(me) : null;
      if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        return;
      }

      const formatData = { user, guild, member };
      const goodbyeMessage = formatWelcomeMessage(
        welcomeConfig.leaveMessage || welcomeConfig.leaveEmbed?.description,
        formatData,
      );
      if (!goodbyeMessage.trim()) return;

      const embedTitle = formatWelcomeMessage(
        welcomeConfig.leaveEmbed?.title || '👋 Goodbye',
        formatData,
      );
      const embedFooter = welcomeConfig.leaveEmbed?.footer
        ? formatWelcomeMessage(welcomeConfig.leaveEmbed.footer, formatData)
        : `Goodbye from ${guild.name}!`;

      if (welcomeConfig.goodbyeStyle === 'embed' && permissions.has(PermissionFlagsBits.EmbedLinks)) {
        const embed = new EmbedBuilder()
          .setTitle(embedTitle.slice(0, 256))
          .setDescription(goodbyeMessage.slice(0, 4096))
          .setColor(welcomeConfig.leaveEmbed?.color || getColor('error') || 0xed4245)
          .setThumbnail(user.displayAvatarURL())
          .addFields(
            { name: 'User', value: `${user.tag}`, inline: true },
            { name: 'Member Count', value: String(guild.memberCount), inline: true },
          )
          .setTimestamp()
          .setFooter({ text: embedFooter.slice(0, 2048) });

        await channel.send({ embeds: [embed] });
      } else {
        for (let start = 0; start < goodbyeMessage.length; start += 2000) {
          const content = goodbyeMessage.slice(start, start + 2000);
          if (content.trim()) await channel.send({ content, allowedMentions: { parse: [] } });
        }
      }
    } catch (error) {
      logger.error('Error in guildMemberRemove:', error);
    }
  },
};
