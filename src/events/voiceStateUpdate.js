import { Events } from 'discord.js';
import { handleTempVoice } from '../services/tempVcService.js';

export default {
  name: Events.VoiceStateUpdate,
  async execute(oldState, newState, client) {
    if (oldState.channelId === newState.channelId) return;
    await Promise.all([
      handleTempVoice(oldState, newState, client),
      updateMusic(oldState, newState, client),
    ]);
  },
};

async function updateMusic(oldState, newState, client) {
  const music = client.music;
  if (!music) return;
  const player = music.getPlayer(newState.guild.id);
  if (!player) return;

  if (newState.id === client.user.id) {
    if (!newState.channelId) {
      await music.handleBotDisconnect(player, oldState.channelId);
      return;
    }
    music.clearIdleTimer(player.guildId);
  } else if (newState.member?.user.bot || oldState.member?.user.bot) {
    return;
  } else if (oldState.channelId !== player.voiceChannelId && newState.channelId !== player.voiceChannelId) {
    return;
  }

  await music.updateVoiceIdle(player);
}
