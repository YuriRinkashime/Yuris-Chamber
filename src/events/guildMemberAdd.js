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

function resolveChannelHint(guild, name, fallback) {
  const channels = guild?.channels?.cache;
  if (channels && typeof channels.values === 'function') {
    const target = name.toLowerCase();
    for (const ch of channels.values()) {
      if (ch?.id && typeof ch.name === 'string' && ch.name.toLowerCase() === target) {
        return `<#${ch.id}>`;
      }
    }
  }
  return fallback;
}

export function buildWelcomeCardPayload({ member, guild, user, welcomeConfig = {}, content }) {
  const formatData = { user, guild, member };
  const displayName = escapeMarkdown(
    truncateText(member?.displayName ?? user?.globalName ?? user?.username ?? 'New Member', 80),
  );
  const serverName = escapeMarkdown(truncateText(guild?.name || 'BANORANT CAFE', 80));
  const title = formatWelcomeMessage(
    welcomeConfig.welcomeEmbed?.title || `Welcome to ${serverName}!`,
    formatData,
  );
  const footerText = formatWelcomeMessage(
    welcomeConfig.welcomeEmbed?.footer || `${guild?.name || 'BANORANT CAFE'} · Grab a seat and queue up`,
    formatData,
  );

  const avatarUrl = member?.displayAvatarURL?.({ size: 256 }) ?? user?.displayAvatarURL?.({ size: 256 });
  const userMention = user?.id ? `<@${user.id}>` : displayName;
  const needsMention = welcomeConfig.welcomePing && user?.id && !String(content).includes(`<@${user.id}>`);

  const verifyHint = resolveChannelHint(guild, 'verify', '`#verify`');
  const birthdayHint = resolveChannelHint(guild, 'setupyour-birthday', '`#setupyour-birthday`');
  const rankHint = resolveChannelHint(guild, 'rank-update', '`#rank-update`');

  const headerLines = [
    `### ☕ ${truncateText(title, 180)}`,
    needsMention
      ? `Hey ${userMention} — welcome to **${serverName}**! Glad you dropped in.`
      : `Welcome in, **${displayName}** — pull up a chair at **${serverName}**.`,
  ];

  const memberCount = guild?.memberCount != null ? `#${Number(guild.memberCount).toLocaleString('en-US')}` : '—';

  const container = createContainer({
    accentColor: welcomeConfig.welcomeEmbed?.color || 'valorant',
    components: [
      safeThumbnailSection(headerLines, avatarUrl, displayName),
      separator(),
      textDisplay(truncateText(content, 2000), 2000),
      separator(),
      textDisplay(
        [
          '**Quick Start**',
          `• **Verify** your profile in ${verifyHint}`,
          `• **Birthday** — run \`/birthday set\` in ${birthdayHint}`,
          `• **VALORANT Rank** — run \`/rankupdate\` or \`/ranklink link\` in ${rankHint}`,
        ].join('\n'),
        600,
      ),
      textDisplay(`-# Member ${memberCount} · ${truncateText(footerText, 180)}`, 240),
    ],
  });

  return buildV2Payload(container, {
    allowedMentions: user?.id ? { users: [user.id] } : { parse: [] },
  });
}

export default {
  name: Events.GuildMemberAdd,
  once: false,

  async execute(member) {
    if (member.user?.bot) return;
    try {
      const { guild, user } = member;
      const welcomeConfig = await getWelcomeConfig(member.client, guild.id).catch((e) => {
        logger.error('guildMemberAdd getWelcomeConfig:', e?.message || e);
        return null;
      });

      if (!welcomeConfig?.enabled) return;
      const channelId = welcomeConfig.channelId;
      if (!channelId) return;

      let channel = guild.channels.cache.get(channelId);
      if (!channel) channel = await guild.channels.fetch(channelId).catch(() => null);
      if (!channel?.isTextBased?.()) return;

      const me = guild.members.me || (await guild.members.fetchMe().catch(() => null));
      const permissions = me ? channel.permissionsFor(me) : null;
      if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        return;
      }

      const formatData = { user, guild, member };
      const rawText =
        welcomeConfig.welcomeMessage ||
        welcomeConfig.message ||
        welcomeConfig.text ||
        null;
      if (!rawText) return;

      const content = formatWelcomeMessage(rawText, formatData);
      if (!content?.trim()) return;

      const payload = buildWelcomeCardPayload({ member, guild, user, welcomeConfig, content });
      await channel.send(payload);
      logger.info(`Welcome (v2) sent for ${user.tag || user.username} in #${channel.name}`);
    } catch (error) {
      logger.error('guildMemberAdd welcome:', error?.message || error);
    }
  },
};
