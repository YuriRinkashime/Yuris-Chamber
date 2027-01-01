import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('reconnect')
    .setDescription('Refresh the voice connection without clearing the queue or changing 24/7 mode')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;
    const check = await checkMusicCommandAccess(interaction, { action: 'reconnect' });
    if (!check.ok) return interaction.editReply({ content: check.reason });

    const { music, player, access } = check;
    const ok = await music.reconnectVoice(player, { idleOnly: access.by === 'idle' });
    return interaction.editReply({
      content: ok
        ? `Reconnected to <#${player.voiceChannelId}>. Queue and 24/7 settings preserved.`
        : 'Playback started. Only a DJ or server manager can reconnect now.',
    });
  },
};
