import {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import {
  getLoggingStatus,
  resolveLogChannel,
  setLogChannel,
  setLoggingEnabled,
} from '../../services/loggingService.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { denyAdmin, isServerAdmin } from '../../utils/permissionGuard.js';
import {
  buildErrorCard,
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
} from '../../utils/componentsV2.js';

const LOG_TYPES = [
  { name: 'Audit logs', value: 'audit' },
  { name: 'Report logs', value: 'reports' },
];

const REQUIRED_CHANNEL_PERMS = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
];

function checkChannelHealth(guild, channelId) {
  if (!channelId) return '⚪ Not configured';
  const channel = guild?.channels?.cache?.get?.(channelId);
  if (!channel) return `<#${channelId}> · ⚠️ Channel not found in server cache`;
  const me = guild?.members?.me;
  if (!me || typeof channel.permissionsFor !== 'function') return `<#${channelId}>`;
  const perms = channel.permissionsFor(me);
  const missing = REQUIRED_CHANNEL_PERMS
    .filter(([, bit]) => !perms?.has?.(bit))
    .map(([name]) => name);
  if (missing.length > 0) {
    return `<#${channelId}> · ⚠️ Missing: ${missing.join(', ')}`;
  }
  return `<#${channelId}> · 🟢 Ready`;
}

export function buildLoggingStatusPayload(guild, config, status) {
  const auditId = resolveLogChannel(config, 'audit');
  const reportsId = resolveLogChannel(config, 'reports');
  const enabled = Boolean(status?.enabled ?? config?.logging?.enabled);
  const ignoredUsers = status?.ignore?.users?.length ?? 0;
  const ignoredChannels = status?.ignore?.channels?.length ?? 0;
  const guildName = String(guild?.name || 'Server').trim() || 'Server';

  const container = createContainer({
    accentColor: enabled ? 'success' : 'warning',
    components: [
      textDisplay(
        `### 🛡️ ${guildName} · Logging Configuration\nStatus: ${enabled ? '🟢 **Enabled**' : '⚪ **Disabled**'}`,
        300,
      ),
      separator(),
      textDisplay(
        [
          '**Destinations**',
          `• **Audit:** ${checkChannelHealth(guild, auditId)}`,
          `• **Reports:** ${checkChannelHealth(guild, reportsId)}`,
          '',
          `**Ignore List:** ${ignoredUsers} user(s) · ${ignoredChannels} channel(s)`,
        ].join('\n'),
        1200,
      ),
      separator(),
      textDisplay(
        '-# Use /logging set, /logging disable, or /logging enable · Verify with /serveraudit check',
        180,
      ),
    ],
  });

  return buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } });
}

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('logging')
    .setDescription('Configure server audit and report logging channels (Admin)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('enable')
        .setDescription('Enable or disable server event logging')
        .addBooleanOption((o) =>
          o
            .setName('enabled')
            .setDescription('Turn logging on or off')
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('set')
        .setDescription('Set the audit or reports log channel')
        .addStringOption((o) =>
          o
            .setName('type')
            .setDescription('Log destination type')
            .addChoices(...LOG_TYPES)
            .setRequired(true),
        )
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Text channel for logs')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('disable')
        .setDescription('Clear the audit or reports log channel')
        .addStringOption((o) =>
          o
            .setName('type')
            .setDescription('Log destination type to clear')
            .addChoices(...LOG_TYPES)
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s.setName('status').setDescription('View current logging configuration'),
    ),

  async execute(interaction) {
    if (!isServerAdmin(interaction)) return denyAdmin(interaction);
    if (!interaction.guildId) return denyAdmin(interaction, 'Use this command inside a server.');
    if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const sub = interaction.options.getSubcommand();
    const { client, guildId, guild } = interaction;

    if (sub === 'enable') {
      const enabled = interaction.options.getBoolean('enabled', true);
      const ok = await setLoggingEnabled(client, guildId, enabled);
      if (!ok) {
        return interaction.editReply(
          buildErrorCard('Update failed', 'Could not save logging state.', 'Try again in a moment.'),
        );
      }
      const container = createContainer({
        accentColor: enabled ? 'success' : 'warning',
        components: [
          textDisplay(
            `### 🛡️ Logging ${enabled ? 'Enabled' : 'Disabled'}\nServer event logging is now **${enabled ? 'enabled' : 'disabled'}**.`,
            400,
          ),
          textDisplay('-# Run /logging status or /serveraudit check to verify channels.', 160),
        ],
      });
      return interaction.editReply(buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } }));
    }

    if (sub === 'set') {
      const type = interaction.options.getString('type', true);
      const channel = interaction.options.getChannel('channel', true);
      const me = guild?.members?.me;
      let warningLine = '';
      if (me && typeof channel.permissionsFor === 'function') {
        const perms = channel.permissionsFor(me);
        const missing = REQUIRED_CHANNEL_PERMS
          .filter(([, bit]) => !perms?.has?.(bit))
          .map(([name]) => name);
        if (missing.length > 0) {
          warningLine = `\n⚠️ Missing bot permissions in <#${channel.id}>: **${missing.join(', ')}**`;
        }
      }

      const ok = await setLogChannel(client, guildId, type, channel.id);
      if (!ok) {
        return interaction.editReply(
          buildErrorCard('Update failed', 'Could not save the log channel.', 'Try again in a moment.'),
        );
      }

      const label = type === 'reports' ? 'Reports' : 'Audit';
      const container = createContainer({
        accentColor: warningLine ? 'warning' : 'success',
        components: [
          textDisplay(
            `### 🛡️ ${label} Log Channel Updated\n**${label}** logs will post in <#${channel.id}>. Logging has been enabled.${warningLine}`,
            600,
          ),
          textDisplay('-# Run /serveraudit check to confirm full logging readiness.', 160),
        ],
      });
      return interaction.editReply(buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } }));
    }

    if (sub === 'disable') {
      const type = interaction.options.getString('type', true);
      const ok = await setLogChannel(client, guildId, type, null);
      if (!ok) {
        return interaction.editReply(
          buildErrorCard('Update failed', 'Could not clear the log channel.', 'Try again in a moment.'),
        );
      }
      const label = type === 'reports' ? 'Reports' : 'Audit';
      const container = createContainer({
        accentColor: 'warning',
        components: [
          textDisplay(
            `### 🛡️ ${label} Log Channel Cleared\nCleared the **${label.toLowerCase()}** log destination. Use \`/logging set\` to assign a new channel.`,
            400,
          ),
          textDisplay('-# Other log destinations and global logging state were preserved.', 160),
        ],
      });
      return interaction.editReply(buildV2Payload(container, { edit: true, allowedMentions: { parse: [] } }));
    }

    const [config, status] = await Promise.all([
      getGuildConfig(client, guildId),
      getLoggingStatus(client, guildId),
    ]);
    return interaction.editReply(buildLoggingStatusPayload(guild, config, status));
  },
};
