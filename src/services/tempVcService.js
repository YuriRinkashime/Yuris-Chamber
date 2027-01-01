import { canManageServer } from '../utils/permissionGuard.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags,
  ModalBuilder, PermissionFlagsBits as P, TextInputBuilder, TextInputStyle } from 'discord.js';
import { getJoinToCreateChannelsKey as roomsKey, getJoinToCreateConfigKey as configKey } from '../utils/database/keys.js';
import { Mutex } from '../utils/mutex.js';
import { trackTask } from '../utils/taskTimers.js';
import { logger } from '../utils/logger.js';

const timers = new Map();
const arrivals = new WeakMap();
const withGuild = (guild, task) => Mutex.runExclusive(roomsKey(guild.id), task);
const warn = error => logger.warn('Temporary voice channel operation failed:', error.message);
const voice = channel => channel?.type === ChannelType.GuildVoice;
function empty(channel) {
  if (channel.members.size) return false;
  // A voice state can arrive before its member is cached.
  for (const state of channel.guild?.voiceStates?.cache.values() ?? []) {
    if (state.channelId === channel.id) return false;
  }
  return true;
}

export function tempPanel(id) {
  const buttons = [['toggle', 'Lock / Unlock'], ['limit', 'Limit'], ['rename', 'Rename'], ['claim', 'Claim']];
  const row = new ActionRowBuilder().addComponents(buttons.map(([action, label]) =>
    new ButtonBuilder().setCustomId(`tempvc:${action}:${id}`).setLabel(label).setStyle(ButtonStyle.Secondary)));
  return {
    content: '**Squad controls** · Owner only. If the owner leaves, a remaining member can claim this room.',
    components: [row.toJSON()],
  };
}

function cancelCleanup(id) {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

export function stopTempVcTimers() {
  for (const id of timers.keys()) cancelCleanup(id);
}

// Re-read ownership and live membership after the grace period, even on startup.
function scheduleCleanup(client, guild, id, retry = true, deleted = false) {
  if (client.stopping) return;
  cancelCleanup(id);
  const timer = setTimeout(() => {
    const cleanup = withGuild(guild, async () => {
      if (timers.get(id) !== timer || client.stopping) return;
      const rooms = await client.db.get(roomsKey(guild.id), {});
      if (!rooms[id]?.ownerId || guild.available === false) return;
      const config = await client.db.get(configKey(guild.id));
      if (config?.lobbyId === id) return;
      let channel = deleted ? null : guild.channels.cache.get(id);
      if (!deleted && !channel) {
        // A cache miss alone cannot distinguish a deleted room from missing access.
        channel = await guild.channels.fetch(id).catch(error => {
          if (error.code !== 10003) throw error;
          return null;
        });
      }
      // Joins cancel synchronously, even while the guild lock is held across awaits.
      if (timers.get(id) !== timer || guild.available === false || client.stopping) return;
      if (channel) {
        if (!voice(channel) || !empty(channel) || channel.deletable === false) return;
        await channel.delete('Empty temporary squad room').catch(error => {
          if (error.code !== 10003) throw error;
        });
      }
      // If persistence fails, retry only the record removal, never a second Discord delete.
      deleted = true;
      delete rooms[id];
      await client.db.set(roomsKey(guild.id), rooms);
    }).catch(error => {
      warn(error);
      if (retry && timers.get(id) === timer && ![50001, 50013].includes(error.code)) {
        scheduleCleanup(client, guild, id, false, deleted);
      }
    }).finally(() => {
      if (timers.get(id) === timer) timers.delete(id);
    });
    return trackTask(client, cleanup);
  }, 5000);
  timer.unref?.();
  timers.set(id, timer);
}

export async function restoreTempVcs(client) {
  if (!client.db) return;
  for (const guild of client.guilds.cache.values()) {
    if (guild.available === false) continue;
    try {
      const rooms = await client.db.get(roomsKey(guild.id), {});
      for (const [id, room] of Object.entries(rooms)) {
        const channel = guild.channels.cache.get(id);
        if (room?.ownerId && (!channel || (voice(channel) && empty(channel)))) scheduleCleanup(client, guild, id);
      }
    } catch (error) { warn(error); }
  }
}

export async function handleTempVoice(oldState, state, client) {
  const { guild, member, channelId } = state;
  if (!client.db || oldState.channelId === channelId) return;
  cancelCleanup(channelId);
  const arrival = Symbol();
  if (member) arrivals.set(member, arrival);
  await withGuild(guild, async () => {
    const previous = oldState.channelId;
    const rooms = await client.db.get(roomsKey(guild.id), {}).catch(error => {
      if (previous) scheduleCleanup(client, guild, previous);
      throw error;
    });
    if (rooms[previous]?.ownerId) scheduleCleanup(client, guild, previous);
    if (!channelId || !member || member.user.bot || rooms[channelId]) return;
    const config = await client.db.get(configKey(guild.id));
    if (config?.lobbyId !== channelId || Object.keys(rooms).length >= 25 ||
        arrivals.get(member) !== arrival || member.voice.channelId !== channelId) return;
    if (config.categoryId && guild.channels.cache.get(config.categoryId)?.type !== ChannelType.GuildCategory) return;
    const name = config.template.replaceAll('{user}', () => member.displayName).slice(0, 100);
    const room = await guild.channels.create({
      name, type: ChannelType.GuildVoice, parent: config.categoryId, reason: 'Join-to-create squad',
    });
    rooms[room.id] = { ownerId: member.id };
    try {
      await client.db.set(roomsKey(guild.id), rooms);
    } catch (error) {
      if (empty(room)) await room.delete('Could not save temporary room').catch(warn);
      throw error;
    }
    // The member may have disconnected while the create request was pending.
    scheduleCleanup(client, guild, room.id);
    if (arrivals.get(member) !== arrival || member.voice.channelId !== channelId) return;
    await member.voice.setChannel(room);
    await room.send(tempPanel(room.id));
  });
}

export async function configureTemp(i, action) {
  if (!canManageServer(i)) return 'Manage Server is required.';
  const { guild, client, options } = i;
  return withGuild(guild, async () => {
    const key = configKey(guild.id);
    if (action === 'disable') {
      await client.db.delete(key);
      return 'Lobby disabled. Existing squad rooms will close when empty.';
    }
    const rooms = await client.db.get(roomsKey(guild.id), {});
    if (action === 'setup') {
      const lobby = options.getChannel('lobby_channel');
      if (!voice(lobby) || rooms[lobby.id]) return 'Choose a permanent voice channel for the lobby.';
      await client.db.set(key, {
        lobbyId: lobby.id,
        categoryId: options.getChannel('category')?.id ?? lobby.parentId ?? null,
        template: options.getString('name_template')?.trim() || '{user}’s squad',
      });
    }
    const config = await client.db.get(key);
    return `Lobby ${config ? `<#${config.lobbyId}>` : 'disabled'} · ${Object.keys(rooms).length}/25 squad rooms`;
  });
}

export function tempModal(action, id) {
  const rename = action === 'rename';
  const input = new TextInputBuilder().setCustomId('value').setLabel(rename ? 'Room name' : 'Limit (0–99, 0 for unlimited)')
    .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(rename ? 100 : 2);
  return new ModalBuilder().setCustomId(`tempvc:${action}:${id}`).setTitle(rename ? 'Rename squad' : 'Squad size')
    .addComponents(new ActionRowBuilder().addComponents(input)).toJSON();
}

export async function controlTemp(i, action, id, value, openModal = false) {
  const { client, guild, user } = i;
  if (!openModal && !i.deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
  const respond = content => openModal ? i.reply({ content, flags: MessageFlags.Ephemeral }) : i.editReply({ content });
  return withGuild(guild, async () => {
    const key = roomsKey(guild.id);
    const rooms = await client.db.get(key, {});
    const room = rooms[id];
    const channel = guild.channels.cache.get(id);
    if (!room?.ownerId || !voice(channel) || !channel.members.has(user.id)) return respond('Join this squad room first.');
    if (action === 'claim') {
      if (channel.members.has(room.ownerId) || guild.voiceStates?.cache.get(room.ownerId)?.channelId === id) {
        return respond('The owner is still here.');
      }
      room.ownerId = user.id;
      await client.db.set(key, rooms);
      return respond('You now own this squad room.');
    }
    if (room.ownerId !== user.id) return respond('Only the room owner can do that.');
    if (openModal) return i.showModal(tempModal(action, id));
    if (action === 'rename') {
      if (!value?.trim() || value.length > 100) return respond('Use a room name of 1–100 characters.');
      await channel.setName(value.trim());
    } else if (action === 'limit') {
      if (!/^\d{1,2}$/.test(value)) return respond('Use a limit from 0 to 99.');
      await channel.setUserLimit(Number(value));
    } else if (action === 'kick') {
      const target = channel.members.get(value);
      if (!target || target.id === user.id || target.user.bot || target.voice.channelId !== id) {
        return respond('Choose another member of this room.');
      }
      await target.voice.disconnect('Squad owner removed a member');
    } else if (['lock', 'unlock', 'toggle'].includes(action)) {
      const everyone = guild.roles.everyone;
      const overwrite = channel.permissionOverwrites.cache.get(everyone.id);
      // Never undo an administrator's denial. Only reverse a lock recorded by this service.
      const locked = Object.hasOwn(room, 'priorConnect');
      const lock = action === 'toggle' ? !locked : action === 'lock';
      if (!locked && overwrite?.deny.has(P.Connect)) return respond('Server settings restrict access to this room.');
      if (lock && !locked) {
        room.priorConnect = overwrite?.allow.has(P.Connect) ? true : null;
        await client.db.set(key, rooms);
        try {
          await channel.permissionOverwrites.edit(everyone, { Connect: false });
        } catch (error) {
          delete room.priorConnect;
          await client.db.set(key, rooms);
          throw error;
        }
      } else if (!lock && locked) {
        await channel.permissionOverwrites.edit(everyone, { Connect: room.priorConnect });
        delete room.priorConnect;
        await client.db.set(key, rooms);
      }
      return respond(lock ? 'Squad locked.' : 'Squad unlocked.');
    } else return respond('Unknown squad control.');
    return respond('Squad updated.');
  });
}
