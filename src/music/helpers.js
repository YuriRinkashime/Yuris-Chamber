import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { buildErrorCard } from '../utils/componentsV2.js';
import { evaluateMusicAccess } from './djGuard.js';
import { getGuildMusicConfig } from './musicState.js';

export function parseSeekTime(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  const parts = raw.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((p) => /^\d{1,3}$/.test(p))) return null;

  const nums = parts.map(Number);
  let totalSeconds = 0;
  if (nums.length === 2) {
    const [minutes, seconds] = nums;
    if (seconds >= 60) return null;
    totalSeconds = minutes * 60 + seconds;
  } else {
    const [hours, minutes, seconds] = nums;
    if (minutes >= 60 || seconds >= 60) return null;
    totalSeconds = hours * 3600 + minutes * 60 + seconds;
  }

  return totalSeconds * 1000;
}

export function getNextRepeatMode(current) {
  if (current === 'off') return 'track';
  if (current === 'track') return 'queue';
  return 'off';
}

export function ensureMusicReady(client) {
  const music = client?.music;
  if (!music?.configured) {
    return {
      ok: false,
      reason: 'Music is not configured on this bot yet (no Lavalink nodes set).',
    };
  }
  if (!music.useable) {
    return {
      ok: false,
      reason: 'All audio nodes are currently offline. Please try again in a moment.',
    };
  }
  return { ok: true, music };
}

export async function prepareMusicCommand(interaction) {
  if (interaction.deferred) return true;
  const ready = ensureMusicReady(interaction.client);
  if (!ready.ok) {
    await interaction.reply(musicError(ready.reason));
    return false;
  }
  const name = interaction.commandName;
  const privateReply = ['play', 'pause', 'resume', 'dj', '247', 'reconnect', 'search', 'nowplaying'].includes(name)
    || (name === 'playlist' && interaction.options.getSubcommand() !== 'load');
  await interaction.deferReply(privateReply ? { flags: MessageFlags.Ephemeral } : {});
  return true;
}

export function musicError(detail) {
  return buildErrorCard('Music unavailable', detail, 'If this persists, ask a server admin to check the audio service.', { ephemeral: true });
}

export function searchNode(music, guildId) {
  const healthy = music.getHealthyNodes();
  const current = music.getPlayer?.(guildId)?.node;
  return healthy.includes(current) ? current : healthy[0];
}

export async function checkQueueAccess(interaction) {
  const check = await checkMusicCommandAccess(interaction, {
    action: 'play', requirePlayer: false, requireDj: false,
  });
  if (!check.ok) return check;
  const voice = interaction.member.voice;
  const bot = interaction.guild?.members?.me;
  const perms = bot && voice.channel?.permissionsFor?.(bot);
  if (perms && (!perms.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak))) {
    return { ok: false, reason: 'I need **Connect** and **Speak** permissions in your voice channel.' };
  }
  return { ...check, voiceChannelId: voice.channelId ?? voice.channel.id };
}

export async function checkMusicCommandAccess(interaction, {
  action = 'control',
  requirePlayer = true,
  requireTrack = false,
  requireVoiceChannel = true,
  requireDj = true,
  deferUpdate = false,
} = {}) {
  const ready = ensureMusicReady(interaction.client);
  if (!ready.ok) {
    return { ok: false, reason: ready.reason };
  }

  const { music } = ready;
  const player = music.getPlayer(interaction.guildId);

  if (requirePlayer && !player) {
    return { ok: false, reason: 'Nothing is currently playing in this server.' };
  }

  if (requireTrack && !player?.queue?.current) {
    return { ok: false, reason: 'There is no track playing right now.' };
  }

  const accessOptions = {
    userId: interaction.user?.id,
    member: interaction.member,
    player,
    action,
    requireVoiceChannel,
    requireDj,
  };
  if (deferUpdate) {
    const voice = evaluateMusicAccess({ ...accessOptions, requireDj: false });
    if (!voice.allowed) return { ok: false, reason: voice.reason, code: voice.code };
    await interaction.deferUpdate();
  }
  const guildMusicConfig = interaction.client?.db && !['queue', 'lyrics'].includes(action)
    ? await getGuildMusicConfig(interaction.client.db, interaction.guildId)
    : null;
  if (player !== music.getPlayer(interaction.guildId) || (requireTrack && !player?.queue?.current)) {
    return { ok: false, reason: 'Playback changed. Please try again.' };
  }
  const access = evaluateMusicAccess({ ...accessOptions, guildMusicConfig });

  if (!access.allowed) {
    return { ok: false, reason: access.reason, code: access.code };
  }

  return { ok: true, music, player, guildMusicConfig, access };
}
