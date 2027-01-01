import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { buildNowPlayingPayload } from '../../music/controlPanel.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Show details and progress for the currently playing track')
    .setContexts(InteractionContextType.Guild),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'nowplaying',
      requirePlayer: true,
      requireTrack: true,
      requireVoiceChannel: false,
      requireDj: false,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    if (interaction.channelId) {
      player.textChannelId = interaction.channelId;
    }

    const panelMessage = music.panels?.sendOrReplace
      ? await music.panels.sendOrReplace(interaction.client, player, guildMusicConfig, { channelId: interaction.channelId })
      : null;

    if (panelMessage) {
      if (!player.paused && !player.queue?.current?.info?.isStream && !music.panels.hasAutoTick?.(interaction.guildId)) {
        music.panels.startAutoTick?.(interaction.client, player, guildMusicConfig);
      }
      return interaction.editReply({ content: 'Now Playing panel updated.' });
    }

    const payload = buildNowPlayingPayload(player, guildMusicConfig, { edit: true });
    return interaction.editReply(payload);
  },
};
