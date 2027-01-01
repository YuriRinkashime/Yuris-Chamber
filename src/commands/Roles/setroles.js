import { isServerAdmin, denyAdmin } from '../../utils/permissionGuard.js';
import {
  SlashCommandBuilder,
  PermissionFlagsBits,
  MessageFlags,
} from 'discord.js';

import { RANKS } from '../../config/valorant.js';
import { getRankRolesKey } from '../../utils/database/keys.js';
import { ACTIVITY, getRankRoles, rankRoleList, rankTier, resolveRankRole } from '../../services/rankRoles.js';

const DEFAULT_RANKS = [ACTIVITY, ...RANKS];

export default {
  data: new SlashCommandBuilder()
    .setName('setroles')
    .setDescription('Create or list rank roles (Admin)')
    .addSubcommand((s) =>
      s.setName('create-ranks').setDescription('Create missing Valorant rank roles'),
    )
    .addSubcommand((s) =>
      s
        .setName('create')
        .setDescription('Create one custom role')
        .addStringOption((o) =>
          o.setName('name').setDescription('Role name').setRequired(true),
        ),
    )
    .addSubcommand((s) =>
      s.setName('list').setDescription('List rank-like roles'),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  category: 'roles',

  async execute(interaction) {
    if (!isServerAdmin(interaction)) return denyAdmin(interaction);
    if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const sub = interaction.options.getSubcommand();
    const guild = interaction.guild;
    const me = guild.members.me;

    if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return interaction.editReply({
        content: 'I need **Manage Roles**.',
      });
    }

    if (sub === 'list') {
      const content = await rankRoleList(interaction.client, guild, DEFAULT_RANKS);
      return interaction.editReply({ content, allowedMentions: { parse: [] } });
    }

    if (sub === 'create-ranks') {
      const mappings = await getRankRoles(interaction.client, guild.id);
      const created = [];
      const skipped = [];
      const ambiguous = [];
      const ids = {};
      for (const name of DEFAULT_RANKS) {
        const { role, missing } = resolveRankRole(guild, mappings, name);
        if (role) {
          ids[name] = role.id;
          skipped.push(name);
        } else if (missing) {
          const added = await guild.roles.create({ name, reason: `setroles by ${interaction.user.tag}` });
          ids[name] = added.id;
          created.push(name);
        } else {
          ambiguous.push(name);
        }
      }
      // A concurrent explicit mapping wins over this setup pass.
      await interaction.client.db.updateAtomic(getRankRolesKey(guild.id), current => {
        const next = { ...current };
        for (const [tier, id] of Object.entries(ids)) {
          if (next[tier] === mappings[tier] && !Object.values(next).includes(id)) next[tier] = id;
        }
        return next;
      });
      return interaction.editReply({
        content: [
          `Created: ${created.join(', ') || 'none'}`,
          `Already existed: ${skipped.join(', ') || 'none'}`,
          ...(ambiguous.length ? [`Multiple matches. Use /ranklink setrole for ${ambiguous.join(', ')}.`] : []),
          'Keep the bot’s highest role above all rank roles.',
        ].join('\n'),
      });
    }

    if (sub === 'create') {
      const name = interaction.options.getString('name', true);
      if (guild.roles.cache.find((r) => r.name === name)) {
        return interaction.editReply({
          content: `Role **${name}** already exists.`,
        });
      }
      const role = await guild.roles.create({
        name,
        reason: `setroles by ${interaction.user.tag}`,
      });
      if (rankTier(name) === name) {
        await interaction.client.db.updateAtomic(getRankRolesKey(guild.id), current => ({ [name]: role.id, ...current }));
      }
      return interaction.editReply({
        content: `Created ${role}. Move it in Server Settings → Roles for priority.`,
      });
    }
  },
};
