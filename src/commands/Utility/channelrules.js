import { isServerAdmin } from '../../utils/permissionGuard.js';
import {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import {
  CHANNEL_RULE_CATEGORIES,
  addCategoryChannelRule,
  addCommandChannelRule,
  buildChannelRulesViewPayload,
  clearCategoryChannelRule,
  clearCommandChannelRule,
  getChannelRules,
  normalizeCommandKey,
  resetChannelRules,
  setVoiceMusicAllowed,
} from '../../services/channelRules.js';

const ALLOWED_CHANNEL_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildVoice,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
];

const CATEGORY_CHOICES = CHANNEL_RULE_CATEGORIES.map(({ key, label }) => ({
  name: label,
  value: key,
}));

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('channelrules')
    .setDescription('Restrict slash commands or categories to specific channels')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((s) =>
      s
        .setName('set-command')
        .setDescription('Allow a specific command in a channel')
        .addStringOption((o) =>
          o
            .setName('command')
            .setDescription('Slash command name')
            .setRequired(true)
            .setAutocomplete(true)
            .setMaxLength(32),
        )
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Channel where this command is allowed')
            .addChannelTypes(...ALLOWED_CHANNEL_TYPES)
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('clear-command')
        .setDescription('Remove a channel from a command rule, or clear the rule entirely')
        .addStringOption((o) =>
          o
            .setName('command')
            .setDescription('Slash command name')
            .setRequired(true)
            .setAutocomplete(true)
            .setMaxLength(32),
        )
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Specific channel to remove (leave empty to clear all)')
            .addChannelTypes(...ALLOWED_CHANNEL_TYPES)
            .setRequired(false),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('set-category')
        .setDescription('Allow a command category in a channel')
        .addStringOption((o) =>
          o
            .setName('category')
            .setDescription('Command category')
            .setRequired(true)
            .addChoices(...CATEGORY_CHOICES),
        )
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Channel where this category is allowed')
            .addChannelTypes(...ALLOWED_CHANNEL_TYPES)
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('clear-category')
        .setDescription('Remove a channel from a category rule, or clear the rule entirely')
        .addStringOption((o) =>
          o
            .setName('category')
            .setDescription('Command category')
            .setRequired(true)
            .addChoices(...CATEGORY_CHOICES),
        )
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Specific channel to remove (leave empty to clear all)')
            .addChannelTypes(...ALLOWED_CHANNEL_TYPES)
            .setRequired(false),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('voice-music')
        .setDescription('Toggle allowing Music commands inside voice channel chats')
        .addBooleanOption((o) =>
          o
            .setName('enabled')
            .setDescription('Allow Music commands in voice channel text chats')
            .setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s.setName('view').setDescription('View all active channel routing rules for this server'),
    )
    .addSubcommand((s) =>
      s.setName('reset').setDescription('Clear all channel routing rules for this server'),
    ),

  async autocomplete(interaction, client) {
    const focused = normalizeCommandKey(interaction.options.getFocused?.() ?? '');
    const names = [...(client?.commands?.keys?.() ?? [])].sort();
    return names
      .filter((name) => !focused || name.includes(focused))
      .slice(0, 25)
      .map((name) => ({ name: `/${name}`, value: name }));
  },

  async execute(interaction) {
    if (!interaction.deferred) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    if (!interaction.guildId) {
      return interaction.editReply({ content: 'Use this command inside a server.' });
    }

    if (!isServerAdmin(interaction)) {
      return interaction.editReply({
        content: 'You need **Administrator** permission to manage channel rules.',
      });
    }

    const { client, guildId, guild, options } = interaction;
    const sub = options.getSubcommand();

    if (sub === 'set-command') {
      const cmdName = normalizeCommandKey(options.getString('command', true));
      const channel = options.getChannel('channel', true);
      if (client.commands?.size && !client.commands.has(cmdName)) {
        return interaction.editReply({
          content: `Unknown command \`/${cmdName}\`. Pick a valid slash command.`,
        });
      }
      const updated = await addCommandChannelRule(client, guildId, cmdName, channel.id);
      const list = (updated.commands[cmdName] ?? []).map((id) => `<#${id}>`).join(', ');
      return interaction.editReply({
        content: `✅ \`/${cmdName}\` is now allowed in: ${list}.`,
        allowedMentions: { parse: [] },
      });
    }

    if (sub === 'clear-command') {
      const cmdName = normalizeCommandKey(options.getString('command', true));
      const channel = options.getChannel('channel', false);
      const updated = await clearCommandChannelRule(client, guildId, cmdName, channel?.id ?? null);
      const remaining = updated.commands[cmdName] ?? [];
      const content = channel && remaining.length
        ? `✅ Removed <#${channel.id}> from \`/${cmdName}\`. Still allowed in: ${remaining.map((id) => `<#${id}>`).join(', ')}.`
        : `✅ Cleared channel restrictions for \`/${cmdName}\`.`;
      return interaction.editReply({ content, allowedMentions: { parse: [] } });
    }

    if (sub === 'set-category') {
      const category = options.getString('category', true);
      const channel = options.getChannel('channel', true);
      const updated = await addCategoryChannelRule(client, guildId, category, channel.id);
      const list = (updated.categories[category] ?? []).map((id) => `<#${id}>`).join(', ');
      return interaction.editReply({
        content: `✅ **${category}** commands are now allowed in: ${list}.`,
        allowedMentions: { parse: [] },
      });
    }

    if (sub === 'clear-category') {
      const category = options.getString('category', true);
      const channel = options.getChannel('channel', false);
      const updated = await clearCategoryChannelRule(client, guildId, category, channel?.id ?? null);
      const remaining = updated.categories[category] ?? [];
      const content = channel && remaining.length
        ? `✅ Removed <#${channel.id}> from **${category}**. Still allowed in: ${remaining.map((id) => `<#${id}>`).join(', ')}.`
        : `✅ Cleared channel restrictions for **${category}** commands.`;
      return interaction.editReply({ content, allowedMentions: { parse: [] } });
    }

    if (sub === 'voice-music') {
      const enabled = options.getBoolean('enabled', true);
      await setVoiceMusicAllowed(client, guildId, enabled);
      return interaction.editReply({
        content: enabled
          ? '✅ Music commands are now automatically allowed inside voice channel text chats.'
          : '✅ Music commands are no longer automatically allowed in voice channel text chats.',
      });
    }

    if (sub === 'view') {
      const rules = await getChannelRules(client, guildId);
      return interaction.editReply(buildChannelRulesViewPayload(rules, guild, { edit: true }));
    }

    if (sub === 'reset') {
      await resetChannelRules(client, guildId);
      return interaction.editReply({
        content: '✅ Cleared all channel routing rules for this server.',
      });
    }
  },
};
