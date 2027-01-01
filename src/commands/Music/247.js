import { isServerAdmin, denyAdmin } from '../../utils/permissionGuard.js';
import { InteractionContextType, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { disableStay247, updateGuildMusicConfig } from '../../music/musicState.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('247')
    .setDescription('Keep the bot connected to your voice channel 24/7')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setContexts(InteractionContextType.Guild)
    .addBooleanOption((option) => option
      .setName('enabled')
      .setDescription('Enable or disable 24/7 voice persistence (omit to toggle)')),

  async execute(interaction) {
    if (!isServerAdmin(interaction)) return denyAdmin(interaction);
    if (!await prepareMusicCommand(interaction)) return;

    const explicit = interaction.options.getBoolean('enabled');
    const check = await checkMusicCommandAccess(interaction, {
      action: '247',
      requirePlayer: false,
      requireTrack: false,
      requireVoiceChannel: explicit !== false,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    const currentEnabled = Boolean(guildMusicConfig?.stay247?.enabled);
    const nextEnabled = explicit !== null ? explicit : !currentEnabled;

    if (nextEnabled) {
      const voiceChannelId = interaction.member?.voice?.channelId ?? player?.voiceChannelId;
      if (!voiceChannelId) {
        return interaction.editReply({ content: 'Join a voice channel to enable 24/7 mode.' });
      }

      const updated = await updateGuildMusicConfig(interaction.client.db, interaction.guildId, {
        stay247: {
          enabled: true,
          voiceChannelId,
          textChannelId: interaction.channelId,
        },
      });

      const activePlayer = await music.getOrCreatePlayer({
        guildId: interaction.guildId,
        voiceChannelId,
        textChannelId: interaction.channelId,
      });
      activePlayer.setData?.('stay247', true);
      activePlayer.stay247 = true;
      music.clearIdleTimer(interaction.guildId);
      await music.panels.refresh(interaction.client, activePlayer, updated);

      return interaction.editReply({
        content: `24/7 voice mode **enabled** in <#${voiceChannelId}>.`,
      });
    }

    const updated = await disableStay247(interaction.client.db, interaction.guildId);
    if (player) {
      player.setData?.('stay247', false);
      player.stay247 = false;
      await music.panels.refresh(interaction.client, player, updated);
      if (!player.playing && !player.paused) {
        music.scheduleIdleDisconnect(interaction.guildId);
      } else {
        await music.updateVoiceIdle(player);
      }
    }

    return interaction.editReply({
      content: '24/7 voice mode **disabled**. The bot will disconnect after 3 minutes of inactivity.',
    });
  },
};
