import { SlashCommandBuilder, MessageFlags, EmbedBuilder } from 'discord.js';
import { getUserLevelData } from '../../services/leveling/leveling.js';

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
    const data = await getUserLevelData(interaction.client, guildId, user.id);

    const embed = new EmbedBuilder()
      .setColor(0xff4655)
      .setTitle('Member level')
      .setDescription(`**${user.tag}** (\`${user.id}\`)\nGuild \`${guildId}\``)
      .addFields(
        { name: 'Level', value: String(data.level ?? 0), inline: true },
        { name: 'XP', value: String(data.xp ?? 0), inline: true },
        { name: 'Total XP', value: String(data.totalXp ?? 0), inline: true },
      )
      .setThumbnail(user.displayAvatarURL({ size: 128 }))
      .setTimestamp();

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
