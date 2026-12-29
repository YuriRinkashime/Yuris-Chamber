import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { isOwner } from '../../../config/bot.js';
import { partyCard, sweepParties } from '../../../services/lfg.js';

export default {
  name: 'lfg',
  async execute(interaction, client, [action, id]) {
    const deny = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    const party = client.lfgParties?.get(id);
    if (!party || party.guildId !== interaction.guildId || party.messageId !== interaction.message.id) {
      return deny('This party is no longer available.');
    }
    if (party.expiresAt <= Date.now()) {
      void sweepParties(client);
      return deny('This party has expired.');
    }
    if (party.busy) return deny('The roster is updating. Try again in a moment.');
    const user = interaction.user.id;
    const leader = user === party.leader;
    if (action === 'ping' || action === 'close') {
      if (!leader && !isOwner(user) && user !== interaction.guild?.ownerId &&
          !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        return deny('Only the leader, an owner or a server manager can do that.');
      }
      if (action === 'ping') {
        return interaction.reply({
          content: `Party check · ${party.members.map(member => `<@${member}>`).join(' ')}`,
          allowedMentions: { parse: [], users: [...party.members] },
        });
      }
    }

    const members = party.members;
    let next;
    if (action === 'join') {
      if (members.includes(user)) return deny('You are already in this party.');
      if (members.length >= party.capacity) return deny('This party is full.');
      next = [...members, user];
    } else if (action === 'leave') {
      if (leader) return deny('Use Close to end your party.');
      if (!members.includes(user)) return deny('You are not in this party.');
      next = members.filter(member => member !== user);
    } else if (action !== 'close') {
      return deny('Unknown party action.');
    }

    // Serialize edits and only commit a roster change after Discord accepts the card.
    party.busy = true;
    try {
      if (action === 'close') {
        await interaction.update(partyCard(party, 'Closed', { edit: true }));
        client.lfgParties.delete(id);
      } else {
        await interaction.update(partyCard({ ...party, members: next }, undefined, { edit: true }));
        party.members = next;
      }
    } finally {
      party.busy = false;
    }
  },
};
