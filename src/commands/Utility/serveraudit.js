import { InteractionContextType, PermissionFlagsBits, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { canAudit, checkServer, scaffoldPreview } from '../../services/serverAudit.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';

export default {
  data: new SlashCommandBuilder().setName('serveraudit').setDescription('Review BANORANT PH server setup privately')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(s => s.setName('check').setDescription('Check roles, permissions, AutoMod and channel settings'))
    .addSubcommand(s => s.setName('scaffold').setDescription('Preview missing recommended channels before creating them')),
  async execute(i, config) {
    if (!i.deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (!canAudit(i)) return i.editReply({ content: 'Only administrators or the bot owner can run this audit.' });
    const result = i.options.getSubcommand() === 'scaffold'
      ? await scaffoldPreview(i)
      : await checkServer(i, config ?? await getGuildConfig(i.client, i.guildId));
    return i.editReply(result);
  },
};
