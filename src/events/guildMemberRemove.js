import { Events, PermissionFlagsBits, escapeMarkdown } from 'discord.js';
import { getWelcomeConfig } from '../utils/database.js';
import { formatWelcomeMessage } from '../utils/welcome.js';
import {
  buildV2Payload,
  createContainer,
  safeThumbnailSection,
  separator,
  textDisplay,
  truncateText,
} from '../utils/componentsV2.js';
import { logger } from '../utils/logger.js';

export function buildGoodbyeCardPayload({ member, guild, user, welcomeConfig = {}, content }) {
  const formatData = { user, guild, member };
  const displayName = escapeMarkdown(
    truncateText(member?.displayName ?? user?.globalName ?? user?.username ?? user?.tag ?? 'Member', 80),
  );
  const title = formatWelcomeMessage(
    welcomeConfig.leaveEmbed?.title || `See you next time, ${displayName}`,
    formatData,
  );
  const footerText = welcomeConfig.leaveEmbed?.footer
    ? formatWelcomeMessage(welcomeConfig.leaveEmbed.footer, formatData)
    : `Thanks for hanging out at ${guild?.name || 'BANORANT CAFE'}`;

  const avatarUrl = member?.displayAvatarURL?.({ size: 256 }) ?? user?.displayAvatarURL?.({ size: 256 });
  const memberCount = guild?.memberCount != null
    ? `${Number(guild.memberCount).toLocaleString('en-US')} members remaining`
    : 'BANORANT CAFE';
  const tagLabel = user?.tag || user?.username || 'Member';

  const container = createContainer({
    accentColor: welcomeConfig.leaveEmbed?.color || 'muted',
    components: [
      safeThumbnailSection(
        [
          `### 👋 ${truncateText(title, 180)}`,
          truncateText(content, 2000),
        ],
        avatarUrl,
        displayName,
      ),
      separator(),
      textDisplay(`-# ${truncateText(tagLabel, 80)} · ${memberCount} · ${truncateText(footerText, 160)}`, 260),
    ],
  });

  return buildV2Payload(container, {
    allowedMentions: { parse: [] },
  });
}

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

      const payload = buildGoodbyeCardPayload({
        member,
        guild,
        user,
        welcomeConfig,
        content: goodbyeMessage,
      });
      await channel.send(payload);
    } catch (error) {
      logger.error('Error in guildMemberRemove:', error);
    }
  },
};
