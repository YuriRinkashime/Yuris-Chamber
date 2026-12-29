import { MessageFlags } from 'discord.js';
import { canAudit, createMissing } from '../../../services/serverAudit.js';

export default {
  name: 'serveraudit',
  async execute(i, client, [guildId, userId, mask]) {
    if (!canAudit(i) || guildId !== i.guildId || userId !== i.user.id || !/^[01]{5}$/.test(mask)) {
      return i.reply({ content: 'Run your own /serveraudit scaffold first.', flags: MessageFlags.Ephemeral });
    }
    await i.deferUpdate();
    return i.editReply(await createMissing(i.guild, mask));
  },
};
