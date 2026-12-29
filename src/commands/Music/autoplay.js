import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { prepareMusicCommand, checkMusicCommandAccess } from '../../music/helpers.js';
import { updateGuildMusicConfig } from '../../music/musicState.js';

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('autoplay')
    .setDescription('Toggle or set automatic related-track queuing when the queue ends')
    .setContexts(InteractionContextType.Guild)
    .addBooleanOption((option) => option
      .setName('enabled')
      .setDescription('Explicitly turn autoplay on or off (omit to toggle)')),

  async execute(interaction) {
    if (!await prepareMusicCommand(interaction)) return;

    const check = await checkMusicCommandAccess(interaction, {
      action: 'autoplay',
      requirePlayer: false,
      requireTrack: false,
      requireVoiceChannel: true,
      requireDj: true,
    });
    if (!check.ok) {
      return interaction.editReply({ content: check.reason });
    }

    const { music, player, guildMusicConfig } = check;
    const explicit = interaction.options.getBoolean('enabled');
    const current = Boolean(player?.getData?.('autoplay') ?? guildMusicConfig?.autoplay);
    const next = explicit !== null ? explicit : !current;

    const updatedConfig = interaction.client?.db
      ? await updateGuildMusicConfig(interaction.client.db, interaction.guildId, { autoplay: next })
      : { ...(guildMusicConfig || {}), autoplay: next };

    if (player) {
      player.setData?.('autoplay', next);
      await music.panels.refresh(interaction.client, player, updatedConfig);
    }

    return interaction.editReply({
      content: `Autoplay is now **${next ? 'enabled' : 'disabled'}**.`,
    });
  },
};
