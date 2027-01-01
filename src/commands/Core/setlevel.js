import { isServerAdmin, denyAdmin } from '../../utils/permissionGuard.js';
import {
  SlashCommandBuilder,
  PermissionFlagsBits,
  MessageFlags,
} from 'discord.js';
import {
  getUserLevelData,
  saveUserLevelData,
  getXpForLevel,
  calculateTotalXp,
  getLevelingConfig,
} from '../../services/leveling/leveling.js';
import { syncMemberLevelRole } from '../../services/leveling/levelRoleSyncService.js';

export default {
  data: new SlashCommandBuilder()
    .setName('setlevel')
    .setDescription('Set a member level (Admin)')
    .addUserOption((o) =>
      o.setName('user').setDescription('Member').setRequired(true),
    )
    .addIntegerOption((o) =>
      o
        .setName('level')
        .setDescription('Level to set (0–1000)')
        .setRequired(true)
        .setMinValue(0)
        .setMaxValue(1000),
    )
    .addIntegerOption((o) =>
      o
        .setName('xp')
        .setDescription('XP into that level (optional, default 0)')
        .setRequired(false)
        .setMinValue(0),
    )
    .addBooleanOption((o) =>
      o
        .setName('announce')
        .setDescription('Post in level-up channel? (default: true)')
        .setRequired(false),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  category: 'core',

  async execute(interaction) {
    if (!isServerAdmin(interaction)) return denyAdmin(interaction);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const user = interaction.options.getUser('user', true);
    const level = interaction.options.getInteger('level', true);
    const xp = interaction.options.getInteger('xp') ?? 0;
    const announce = interaction.options.getBoolean('announce') ?? true;
    const guildId = interaction.guildId;
    const guild = interaction.guild;

    const data = await getUserLevelData(interaction.client, guildId, user.id);
    const oldLevel = data.level ?? 0;
    data.level = level;
    data.xp = xp;
    data.totalXp = calculateTotalXp(level, xp);
    data.lastMessage = Date.now();

    await saveUserLevelData(interaction.client, guildId, user.id, data);

    const config = guild
      ? await getLevelingConfig(interaction.client, guildId).catch(() => null)
      : null;

    let roleSync = null;
    if (guild && config?.roleRewards && Object.keys(config.roleRewards).length > 0) {
      try {
        const member =
          interaction.options.getMember?.('user')
          ?? guild.members?.cache?.get?.(user.id)
          ?? (typeof guild.members?.fetch === 'function'
            ? await guild.members.fetch(user.id).catch(() => null)
            : null);
        if (member) {
          roleSync = await syncMemberLevelRole(guild, member, config.roleRewards, level, {
            reason: 'Admin /setlevel role sync',
          });
        }
      } catch {
        // non-fatal
      }
    }

    let announced = false;
    if (announce && guild) {
      try {
        const channelId = config?.levelUpChannel;
        let channel = channelId
          ? guild.channels.cache.get(channelId)
          : null;
        if (!channel && channelId) {
          channel = await guild.channels.fetch(channelId).catch(() => null);
        }
        if (!channel && guild.systemChannel) {
          channel = guild.systemChannel;
        }

        if (channel?.isTextBased?.()) {
          // Same style as normal level-ups, plus modifier note
          const template =
            config?.levelUpMessage ||
            '{user} has leveled up to level {level}!';
          const memberMention = `<@${user.id}>`;
          const text = template
            .replace(/\{user\}/g, memberMention)
            .replace(/\{level\}/g, String(level))
            .replace(/\{xp\}/g, String(xp))
            .replace(/\{xpNeeded\}/g, String(getXpForLevel(level)));

          await channel.send({
            content: `${text}\n-# modified by Yuri`,
            allowedMentions: { users: [user.id] },
          });
          announced = true;
        }
      } catch (e) {
        // non-fatal
      }
    }

    const roleNotes = [];
    if (roleSync?.addedRoleId) roleNotes.push(`added <@&${roleSync.addedRoleId}>`);
    if (roleSync?.removedRoleIds?.length) {
      roleNotes.push(`removed ${roleSync.removedRoleIds.map((id) => `<@&${id}>`).join(', ')}`);
    }

    const next = getXpForLevel(level);
    return interaction.editReply({
      content:
        `Set **${user.tag}** from **${oldLevel}** → **level ${level}** ` +
        `(${xp}/${next} XP this level).\n` +
        `Total XP: **${data.totalXp}**` +
        (roleNotes.length ? `\nLevel role synced: ${roleNotes.join(' · ')}.` : '') +
        (announced ? `\nPosted in the level-up channel.` : ''),
      allowedMentions: { parse: [] },
    });
  },
};
