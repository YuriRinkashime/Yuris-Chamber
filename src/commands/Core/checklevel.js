import { SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import { getLevelingConfig, getUserLevelData, getXpForLevel } from '../../services/leveling/leveling.js';
import {
  buildV2Payload,
  createContainer,
  renderProgressBar,
  safeThumbnailSection,
  separator,
  textDisplay,
  truncateText,
} from '../../utils/componentsV2.js';

export function buildCheckLevelPayload({ user, member, guild, data, config = {} }) {
  const displayName = escapeMarkdown(
    truncateText(member?.displayName ?? user?.globalName ?? user?.username ?? user?.tag ?? 'Member', 80),
  );
  const avatarUrl = member?.displayAvatarURL?.({ size: 256 }) ?? user?.displayAvatarURL?.({ size: 256 });
  const level = Math.max(0, Number(data?.level ?? 0));
  const xp = Math.max(0, Number(data?.xp ?? 0));
  const totalXp = Math.max(0, Number(data?.totalXp ?? 0));
  const goal = getXpForLevel(Math.min(1000, level));
  const remaining = Math.max(0, goal - xp);
  const bar = renderProgressBar(xp, goal, 12);

  const rewardEntries = Object.entries(config?.roleRewards || {})
    .map(([lvl, roleId]) => [Number(lvl), roleId])
    .filter(([lvl, roleId]) => Number.isInteger(lvl) && lvl > 0 && Boolean(roleId))
    .sort((a, b) => a[0] - b[0]);

  const unlocked = rewardEntries.filter(([lvl]) => lvl <= level);
  const nextReward = rewardEntries.find(([lvl]) => lvl > level);

  const statsLines = [
    `**Level ${level}** · Total XP **${totalXp.toLocaleString('en-US')}**`,
    `\`${bar}\` **${xp.toLocaleString('en-US')} / ${goal.toLocaleString('en-US')} XP**`,
    `Next level (**Level ${level + 1}**): **${remaining.toLocaleString('en-US')} XP** remaining`,
  ];

  if (unlocked.length > 0) {
    const unlockedText = unlocked.map(([lvl, roleId]) => `<@&${roleId}> (Lv.${lvl})`).join(' · ');
    statsLines.push(`🏆 **Unlocked Rewards:** ${unlockedText}`);
  }
  if (nextReward) {
    statsLines.push(`🎯 **Next Reward:** <@&${nextReward[1]}> at **Level ${nextReward[0]}**`);
  }

  const container = createContainer({
    accentColor: 'valorant',
    components: [
      safeThumbnailSection(
        [
          `### 📈 ${displayName} · Level Progress`,
          `${escapeMarkdown(user?.tag || user?.username || 'Member')} (\`${user?.id || 'unknown'}\`)`,
        ],
        avatarUrl,
        displayName,
      ),
      separator(),
      textDisplay(statsLines.join('\n'), 1200),
      textDisplay(`-# ${truncateText(guild?.name || 'BANORANT CAFE', 80)} · Leveling`, 160),
    ],
  });

  return buildV2Payload(container, { ephemeral: true, allowedMentions: { parse: [] } });
}

export default {
  data: new SlashCommandBuilder()
    .setName('checklevel')
    .setDescription('View a member’s level and XP in this server')
    .addUserOption((o) =>
      o.setName('user').setDescription('Member to inspect').setRequired(true),
    ),
  category: 'core',
  async execute(interaction) {
    const user = interaction.options.getUser('user', true);
    const guildId = interaction.guildId;
    const member = interaction.options.getMember?.('user') ?? interaction.guild?.members?.cache?.get?.(user.id) ?? null;
    const [data, config] = await Promise.all([
      getUserLevelData(interaction.client, guildId, user.id),
      getLevelingConfig(interaction.client, guildId).catch(() => ({})),
    ]);

    return interaction.reply(
      buildCheckLevelPayload({
        user,
        member,
        guild: interaction.guild,
        data,
        config,
      }),
    );
  },
};
