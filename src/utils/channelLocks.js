import { PermissionFlagsBits as P } from 'discord.js';

export async function channelAllows(client, guildId, channel, member, commandName) {
  const permissions = member?.permissions;
  if (permissions?.has(P.Administrator) || permissions?.has(P.ManageMessages)) return true;
  const locks = await client.db.get('guild:' + guildId + ':channelLocks', {});
  const lock = locks[channel.id] ?? (channel.isThread?.() && locks[channel.parentId]);
  return !lock?.commands?.length || lock.commands.includes(commandName);
}
