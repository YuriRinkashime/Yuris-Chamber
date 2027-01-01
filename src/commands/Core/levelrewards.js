import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import {
  getLevelingConfig,
  saveLevelingConfig,
} from '../../services/leveling/leveling.js';
import { denyAdmin, isServerAdmin } from '../../utils/permissionGuard.js';
import {
  buildErrorCard,
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
} from '../../utils/componentsV2.js';

export function validateRewardRole(guild, role) {
  if (!role || role.id === guild?.id) {
    return 'Cannot use `@everyone` as a level reward role.';
  }
  if (role.managed) {
    return `<@&${role.id}> is a managed integration role and cannot be assigned by the bot.`;
  }
  const me = guild?.members?.me;
  if (me?.permissions && !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return 'I need the **Manage Roles** permission to assign level reward roles.';
  }
  if (me?.roles?.highest && !(role.position < me.roles.highest.position)) {
    return `Role hierarchy blocks <@&${role.id}>. Move my highest role above it first.`;
  }
  return null;
}

export function buildLevelRewardsListPayload(guild, config) {
  const rewards = config?.roleRewards || {};
  const sorted = Object.entries(rewards)
    .map(([level, roleId]) => [Number(level), roleId])
    .filter(([level, roleId]) => Number.isInteger(level) && level > 0 && Boolean(roleId))
    .sort((a, b) => a[0] - b[0]);

  const guildName = String(guild?.name || 'Server').trim() || 'Server';
  const me = guild?.members?.me;

  const lines = sorted.map(([level, roleId]) => {
    const role = guild?.roles?.cache?.get?.(roleId);
    if (!role) return `• **Level ${level}** → <@&${roleId}> · ⚠️ Role missing`;
    if (role.managed || (me?.roles?.highest && !(role.position < me.roles.highest.position))) {
      return `• **Level ${level}** → <@&${roleId}> · ⚠️ Above bot role or managed`;
    }
    return `• **Level ${level}** → <@&${roleId}>`;
  });

  const container = createContainer({
    accentColor: sorted.length ? 'valorant' : 'muted',
    components: [
      textDisplay(
        `### 🏆 ${guildName} · Level Rewards\n**${sorted.length}** milestone reward${sorted.length === 1 ? '' : 's'} configured.`,
        300,
      ),
      separator(),
      textDisplay(
        lines.length
          ? lines.join('\n')
          : 'No level rewards configured yet. Use `/levelrewards set <level> <role>` to add one.',
        2800,
      ),
      separator(),
      textDisplay('-# Roles are awarded automatically on level-up · Verify with /serveraudit check', 180),
    ],
  });

  return buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } });
}

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('levelrewards')
    .setDescription('Configure role rewards for leveling milestones (Admin)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('set')
        .setDescription('Assign a role reward to a level milestone')
        .addIntegerOption((o) =>
          o
            .setName('level')
            .setDescription('Level required to unlock the role (1–1000)')
            .setMinValue(1)
            .setMaxValue(1000)
            .setRequired(true),
        )
        .addRoleOption((o) =>
          o
            .setName('role')
            .setDescription('Role to award when reaching this level')
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('remove')
        .setDescription('Remove the role reward for a level milestone')
        .addIntegerOption((o) =>
          o
            .setName('level')
            .setDescription('Level milestone to remove (1–1000)')
            .setMinValue(1)
            .setMaxValue(1000)
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s.setName('list').setDescription('List all configured level reward roles'),
    ),

  async execute(interaction) {
    if (!isServerAdmin(interaction)) return denyAdmin(interaction);
    if (!interaction.guildId) return denyAdmin(interaction, 'Use this command inside a server.');
    if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const sub = interaction.options.getSubcommand();
    const { client, guildId, guild } = interaction;

    if (sub === 'set') {
      const level = interaction.options.getInteger('level', true);
      const role = interaction.options.getRole('role', true);
      const problem = validateRewardRole(guild, role);
      if (problem) {
        return interaction.editReply(
          buildErrorCard('Cannot assign role reward', problem, 'Choose a non-managed role below the bot’s highest role.'),
        );
      }

      const config = await getLevelingConfig(client, guildId);
      config.roleRewards = { ...(config.roleRewards || {}), [String(level)]: role.id };
      await saveLevelingConfig(client, guildId, config);

      const container = createContainer({
        accentColor: 'success',
        components: [
          textDisplay(
            `### 🏆 Level Reward Saved\nMembers reaching **Level ${level}** will now unlock <@&${role.id}>.`,
            400,
          ),
          textDisplay('-# Run /levelrewards list to view all milestones or /serveraudit check to verify.', 180),
        ],
      });
      return interaction.editReply(buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } }));
    }

    if (sub === 'remove') {
      const level = interaction.options.getInteger('level', true);
      const config = await getLevelingConfig(client, guildId);
      const rewards = { ...(config.roleRewards || {}) };
      const key = String(level);
      if (!Object.prototype.hasOwnProperty.call(rewards, key)) {
        const missing = createContainer({
          accentColor: 'warning',
          components: [
            textDisplay(
              `### 🏆 No Reward Found\nThere is no role reward configured for **Level ${level}**.`,
              300,
            ),
            textDisplay('-# Run /levelrewards list to see configured levels.', 160),
          ],
        });
        return interaction.editReply(buildV2Payload(missing, { edit: true, allowedMentions: { parse: [] } }));
      }

      const removedRoleId = rewards[key];
      delete rewards[key];
      config.roleRewards = rewards;
      await saveLevelingConfig(client, guildId, config);

      const container = createContainer({
        accentColor: 'success',
        components: [
          textDisplay(
            `### 🏆 Level Reward Removed\nRemoved <@&${removedRoleId}> from **Level ${level}**.`,
            400,
          ),
          textDisplay('-# Existing member roles were not stripped automatically.', 160),
        ],
      });
      return interaction.editReply(buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } }));
    }

    const config = await getLevelingConfig(client, guildId);
    return interaction.editReply(buildLevelRewardsListPayload(guild, config));
  },
};
