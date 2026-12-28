import {
  SlashCommandBuilder,
  MessageFlags,
} from 'discord.js';
import { applyAgeRole, setBirthday, getUserBirthday, deleteBirthday } from '../../services/birthdayService.js';

export default {
  data: new SlashCommandBuilder()
    .setName('birthday')
    .setDescription('Set or view your birthday (auto age roles)')
    .addSubcommand((s) =>
      s
        .setName('set')
        .setDescription('Set your birthday (YYYY-MM-DD)')
        .addIntegerOption((o) =>
          o.setName('year').setDescription('Birth year e.g. 2008').setRequired(true).setMinValue(1950).setMaxValue(new Date().getUTCFullYear() - 13),
        )
        .addIntegerOption((o) =>
          o.setName('month').setDescription('Month 1-12').setRequired(true).setMinValue(1).setMaxValue(12),
        )
        .addIntegerOption((o) =>
          o.setName('day').setDescription('Day 1-31').setRequired(true).setMinValue(1).setMaxValue(31),
        ),
    )
    .addSubcommand((s) =>
      s.setName('view').setDescription('View your saved birthday'),
    )
    .addSubcommand((s) =>
      s.setName('remove').setDescription('Remove your birthday'),
    ),

  async execute(interaction) {
    if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const sub = interaction.options.getSubcommand();
    const client = interaction.client;
    const guildId = interaction.guildId;
    const userId = interaction.user.id;

    if (sub === 'set') {
      const year = interaction.options.getInteger('year');
      const month = interaction.options.getInteger('month');
      const day = interaction.options.getInteger('day');

      const { data } = await setBirthday(client, guildId, userId, month, day, year);
      const { age, today } = data;
      const roleName = await applyAgeRole(interaction.member, year, month, day, today).catch(() => null);

      return interaction.editReply({
        content:
          `✅ Birthday saved: **${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}**\n` +
          `Age: **${age}** → role **${roleName || 'none'}**\n` +
          `On your birthday the bot will greet you and update your age role if needed.`,
      });
    }

    if (sub === 'view') {
      const b = await getUserBirthday(client, guildId, userId);
      if (!b) {
        return interaction.editReply({
          content: '❌ No birthday set. Use `/birthday set`.',
        });
      }
      const yearPart = b.year ? `${b.year}-` : '';
      return interaction.editReply({
        content: `🎂 Your birthday: **${yearPart}${b.monthName} ${b.day}**`,
      });
    }

    if (sub === 'remove') {
      await deleteBirthday(client, guildId, userId);
      return interaction.editReply({
        content: '✅ Birthday removed.',
      });
    }
  },
};
