import { isServerAdmin, denyAdmin } from '../../utils/permissionGuard.js';
import { randomBytes } from 'node:crypto';
import { ExpiringMap } from '../../utils/expiringMap.js';
export { endSimpleGiveaway } from '../../services/giveawayService.js';
import { parseFlexibleDuration } from '../../utils/duration.js';
import {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  LabelBuilder,
  ChannelType,
} from 'discord.js';

const drafts = new ExpiringMap(256);
setInterval(() => drafts.sweep(), 60_000).unref();

export function consumeDraft(interaction) {
  const token = interaction.customId.split(':')[1];
  const draft = drafts.get(token);
  if (!draft || draft.guildId !== interaction.guildId || draft.userId !== interaction.user.id) return null;
  drafts.delete(token);
  return draft;
}

export default {
  data: new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('Start a giveaway (opens a form)')
    .addChannelOption((o) =>
      o
        .setName('channel')
        .setDescription('Where to post (default: this channel)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false),
    )
    .addIntegerOption((o) =>
      o
        .setName('min_level')
        .setDescription('Minimum level to enter')
        .setMinValue(0)
        .setMaxValue(1000)
        .setRequired(false),
    )
    .addRoleOption((o) =>
      o
        .setName('min_age_range')
        .setDescription('Required age-range role (e.g. 18-23)')
        .setRequired(false),
    )
    .addRoleOption((o) =>
      o
        .setName('min_rank')
        .setDescription('Required rank role')
        .setRequired(false),
    )
    .addRoleOption((o) =>
      o
        .setName('required_role')
        .setDescription('Any extra required role')
        .setRequired(false),
    )
    .addRoleOption((o) =>
      o
        .setName('mention_role')
        .setDescription('Ping a role when the giveaway is posted')
        .setRequired(false),
    )
    .addUserOption((o) =>
      o
        .setName('mention_user')
        .setDescription('Ping a user when the giveaway is posted')
        .setRequired(false),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  category: 'fun',

  async execute(interaction) {
    if (!isServerAdmin(interaction)) return denyAdmin(interaction);
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    const minLevel = interaction.options.getInteger('min_level');
    const ageRole = interaction.options.getRole('min_age_range');
    const rankRole = interaction.options.getRole('min_rank');
    const extraRole = interaction.options.getRole('required_role');
    const mentionRole = interaction.options.getRole('mention_role');
    const mentionUser = interaction.options.getUser('mention_user');

    const token = randomBytes(16).toString('hex');
    drafts.set(token, {
      expiresAt: Date.now() + 15 * 60_000,
      guildId: interaction.guildId,
      userId: interaction.user.id,
      channelId: channel.id, minLevel,
      ageRoleId: ageRole?.id, rankRoleId: rankRole?.id, extraRoleId: extraRole?.id,
      mentionRoleId: mentionRole?.id, mentionUserId: mentionUser?.id,
    });

    const modal = new ModalBuilder()
      .setCustomId(`giveaway_modal:${token}`)
      .setTitle('Create giveaway');

    modal.addLabelComponents(
      new LabelBuilder().setLabel('Prize').setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('prize')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(200),
      ),
      new LabelBuilder().setLabel('Duration e.g. 2h / 1d / 1w / 1mo / 1y').setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('duration')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(20),
      ),
      new LabelBuilder().setLabel('Number of winners').setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('winners')
          .setStyle(TextInputStyle.Short)
          .setValue('1')
          .setRequired(true)
          .setMaxLength(2),
      ),
      new LabelBuilder().setLabel('Extra description (optional)').setTextInputComponent(
        new TextInputBuilder()
          .setCustomId('description')
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(false)
          .setMaxLength(500),
      ),
    );

    await interaction.showModal(modal);
  },
};

export function parseDuration(str) {
  // Supports 30s, 5m, 2h, 1d, 1w, 2mo, 1y, 1d12h — max 1 year
  return parseFlexibleDuration(str, {
    minMs: 10_000,
    maxMs: 365 * 86_400_000,
  });
}
