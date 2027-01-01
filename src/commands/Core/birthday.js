import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  escapeMarkdown,
} from 'discord.js';
import {
  ageFromYMD,
  ageRoleName,
  applyAgeRole,
  birthdayDate,
  deleteBirthday,
  getUserBirthday,
  setBirthday,
} from '../../services/birthdayService.js';
import { getGuildConfig, setConfigValue } from '../../services/config/guildConfig.js';
import { denyAdmin, isServerAdmin } from '../../utils/permissionGuard.js';
import {
  buildErrorCard,
  buildV2Payload,
  createContainer,
  safeThumbnailSection,
  separator,
  textDisplay,
  truncateText,
} from '../../utils/componentsV2.js';

function validateBirthdayRole(guild, role) {
  if (!role || role.id === guild?.id) {
    return 'Cannot use `@everyone` as the birthday highlight role.';
  }
  if (role.managed) {
    return `<@&${role.id}> is a managed integration role and cannot be assigned by the bot.`;
  }
  const me = guild?.members?.me;
  if (me?.permissions && !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return 'I need the **Manage Roles** permission to assign the birthday highlight role.';
  }
  if (me?.roles?.highest && !(role.position < me.roles.highest.position)) {
    return `Role hierarchy blocks <@&${role.id}>. Move my highest role above it first.`;
  }
  return null;
}

export function buildBirthdayViewPayload({ user, member, birthday, config = {} }) {
  const displayName = escapeMarkdown(
    truncateText(member?.displayName ?? user?.globalName ?? user?.username ?? 'Member', 80),
  );
  const avatarUrl = member?.displayAvatarURL?.({ size: 256 }) ?? user?.displayAvatarURL?.({ size: 256 });

  if (!birthday) {
    const container = createContainer({
      accentColor: 'muted',
      components: [
        safeThumbnailSection(
          [
            `### 🎂 ${displayName} · Birthday`,
            'No birthday is saved yet. Use `/birthday set` to register yours and receive automatic age roles.',
          ],
          avatarUrl,
          displayName,
        ),
        textDisplay('-# BANORANT CAFE · Birthdays', 120),
      ],
    });
    return buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } });
  }

  const yearPart = birthday.year ? `${birthday.year}-` : '';
  const today = birthdayDate(config);
  const age = birthday.year ? ageFromYMD(birthday.year, birthday.month, birthday.day, today) : null;
  const ageRole = age != null ? ageRoleName(age) : null;

  const details = [
    `📅 **Date:** **${yearPart}${birthday.monthName} ${birthday.day}**`,
    ...(age != null ? [`🎈 **Age:** **${age}**${ageRole ? ` · Age role **${ageRole}**` : ''}`] : []),
    ...(config?.birthdayRoleId ? [`✨ **Birthday Highlight Role:** <@&${config.birthdayRoleId}>`] : []),
  ];

  const container = createContainer({
    accentColor: 'yuri',
    components: [
      safeThumbnailSection(
        [
          `### 🎂 ${displayName} · Birthday`,
          'Your saved birthday and automatic age-role details.',
        ],
        avatarUrl,
        displayName,
      ),
      separator(),
      textDisplay(details.join('\n'), 800),
      separator(),
      textDisplay('-# Use /birthday set to update or /birthday remove to clear your birthday.', 160),
    ],
  });

  return buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } });
}

export default {
  data: new SlashCommandBuilder()
    .setName('birthday')
    .setDescription('Set or view your birthday (auto age roles)')
    .setContexts(InteractionContextType.Guild)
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
    )
    .addSubcommand((s) =>
      s
        .setName('role')
        .setDescription('Set the server birthday highlight role (Admin)')
        .addRoleOption((o) =>
          o
            .setName('role')
            .setDescription('Role awarded on members’ birthdays')
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('clear-role')
        .setDescription('Clear the server birthday highlight role (Admin)'),
    ),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'role' || sub === 'clear-role') {
      if (!isServerAdmin(interaction)) return denyAdmin(interaction);
      if (!interaction.guildId) return denyAdmin(interaction, 'Use this command inside a server.');
    }

    if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const client = interaction.client;
    const guildId = interaction.guildId;
    const userId = interaction.user.id;

    if (sub === 'role') {
      const role = interaction.options.getRole('role', true);
      const problem = validateBirthdayRole(interaction.guild, role);
      if (problem) {
        return interaction.editReply(
          buildErrorCard('Cannot set birthday role', problem, 'Choose a non-managed role below the bot’s highest role.'),
        );
      }

      await setConfigValue(client, guildId, 'birthdayRoleId', role.id);
      const container = createContainer({
        accentColor: 'success',
        components: [
          textDisplay(
            `### 🎂 Birthday Role Updated\nMembers celebrating their birthday will receive <@&${role.id}>.`,
            400,
          ),
          textDisplay('-# Run /serveraudit check to verify role hierarchy and readiness.', 160),
        ],
      });
      return interaction.editReply(buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } }));
    }

    if (sub === 'clear-role') {
      await setConfigValue(client, guildId, 'birthdayRoleId', null);
      const container = createContainer({
        accentColor: 'warning',
        components: [
          textDisplay(
            '### 🎂 Birthday Role Cleared\nCleared the server birthday highlight role. Use `/birthday role` to assign a new one.',
            400,
          ),
          textDisplay('-# Member birthdays and age roles remain intact.', 160),
        ],
      });
      return interaction.editReply(buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } }));
    }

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
      const [b, config] = await Promise.all([
        getUserBirthday(client, guildId, userId),
        getGuildConfig(client, guildId).catch(() => ({})),
      ]);
      return interaction.editReply(
        buildBirthdayViewPayload({
          user: interaction.user,
          member: interaction.member,
          birthday: b,
          config,
        }),
      );
    }

    if (sub === 'remove') {
      await deleteBirthday(client, guildId, userId);
      return interaction.editReply({
        content: '✅ Birthday removed.',
      });
    }
  },
};
