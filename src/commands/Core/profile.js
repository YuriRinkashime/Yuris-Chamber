import { ActionRowBuilder, ButtonBuilder, ButtonStyle, InteractionContextType, SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import { getUserBirthday } from '../../services/birthdayService.js';
import { getUserLevelData, getXpForLevel } from '../../services/leveling/leveling.js';
import { getLinkedRank } from '../../services/rankLinkService.js';
import { buildErrorCard, buildV2Payload, createContainer, section, separator, textDisplay, truncateText } from '../../utils/componentsV2.js';
import { guildRankings } from './leaderboard.js';

export function buildProfilePayload({ user, member, level, xp, standing, link, birthday }) {
  const name = escapeMarkdown(truncateText(member?.displayName ?? user.globalName ?? user.username, 80));
  const avatar = member?.displayAvatarURL?.({ size: 256 }) ?? user.displayAvatarURL?.({ size: 256 });
  const joined = member?.joinedTimestamp ?? member?.joinedAt?.getTime();
  const dates = [
    joined && `Joined <t:${Math.floor(joined / 1000)}:D>`,
    birthday && `Birthday · ${birthday.monthName} ${birthday.day}`,
  ].filter(Boolean);
  const goal = getXpForLevel(level);
  const filled = Math.min(12, Math.floor(12 * xp / goal));
  const bar = '▰'.repeat(filled) + '▱'.repeat(12 - filled);
  const riot = link
    ? `**${link.name}#${link.tag}**\n${link.lastRank ?? 'Unranked'} · ${link.lastRR ?? '—'} RR · Peak ${link.peakRank ?? '—'}`
    : 'No linked account · Use /ranklink link to connect yours.';
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`profile:stats:${user.id}`).setLabel('Valostats').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('profile:sync').setLabel('Sync Rank').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('profile:leaderboard').setLabel('Leaderboard').setStyle(ButtonStyle.Secondary),
  );
  return buildV2Payload(createContainer({
    accentColor: 'yuri',
    components: [
      section([`### ${name}\n${dates.join('  •  ')}`], avatar),
      separator(),
      textDisplay(`**Level ${level}** · Leaderboard ${standing ? '#' + standing : 'Unranked'}\n${bar}  ${xp} / ${goal} XP`, 220),
      separator(),
      textDisplay(`**VALORANT**\n${riot}`, 320),
      row,
      textDisplay('-# Sync Rank updates your own linked account.'),
    ],
  }), { edit: true, allowedMentions: { parse: [] } });
}

export default {
  slashOnly: true,
  data: new SlashCommandBuilder().setName('profile')
    .setDescription('View a server profile, XP progress and linked VALORANT rank')
    .setContexts(InteractionContextType.Guild)
    .addUserOption(o => o.setName('user').setDescription('Member to view (defaults to you)')),
  async execute(i) {
    if (!i.guildId) return i.reply(buildErrorCard('Server only', 'Profiles belong to a server.', 'Run /profile in a server channel.', { ephemeral: true }));
    const user = i.options.getUser('user') ?? i.user;
    const member = user.id === i.user.id ? i.member : i.options.getMember?.('user') ?? i.guild?.members?.cache?.get(user.id);
    if (!member) return i.reply(buildErrorCard('Member unavailable', 'This user is outside the server.', 'Select a current member.', { ephemeral: true }));
    await i.deferReply();
    const [progress, rows, link, birthday] = await Promise.all([
      getUserLevelData(i.client, i.guildId, user.id),
      guildRankings(i.client, i.guildId),
      getLinkedRank(i.client, i.guildId, user.id),
      getUserBirthday(i.client, i.guildId, user.id),
    ]);
    const standing = rows.findIndex(row => row.id === user.id) + 1;
    return i.editReply(buildProfilePayload({ user, member, ...progress, standing, link, birthday }));
  },
};
