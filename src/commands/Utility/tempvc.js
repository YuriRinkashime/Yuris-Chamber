import { ChannelType, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { configureTemp, controlTemp } from '../../services/tempVcService.js';

export default {
  data: new SlashCommandBuilder().setName('tempvc').setDescription('Configure the lobby or manage your squad room')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(s => s.setName('setup').setDescription('Configure join-to-create (Manage Server)')
      .addChannelOption(o => o.setName('lobby_channel').setDescription('Lobby voice channel')
        .addChannelTypes(ChannelType.GuildVoice).setRequired(true))
      .addChannelOption(o => o.setName('category').setDescription('Squad category').addChannelTypes(ChannelType.GuildCategory))
      .addStringOption(o => o.setName('name_template').setDescription('Use {user} for the owner’s name').setMaxLength(100)))
    .addSubcommand(s => s.setName('disable').setDescription('Disable the lobby (Manage Server)'))
    .addSubcommand(s => s.setName('status').setDescription('Inspect the lobby (Manage Server)'))
    .addSubcommand(s => s.setName('rename').setDescription('Rename your squad room')
      .addStringOption(o => o.setName('name').setDescription('Room name').setRequired(true).setMaxLength(100)))
    .addSubcommand(s => s.setName('limit').setDescription('Change your squad size')
      .addIntegerOption(o => o.setName('limit').setDescription('0 for unlimited').setRequired(true).setMinValue(0).setMaxValue(99)))
    .addSubcommand(s => s.setName('lock').setDescription('Lock your room to new arrivals'))
    .addSubcommand(s => s.setName('unlock').setDescription('Unlock your room'))
    .addSubcommand(s => s.setName('kick').setDescription('Disconnect a member from your squad')
      .addUserOption(o => o.setName('member').setDescription('Squad member').setRequired(true))),
  async execute(i) {
    const action = i.options.getSubcommand();
    if (['setup', 'disable', 'status'].includes(action)) {
      if (!i.deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
      return i.editReply({ content: await configureTemp(i, action) });
    }
    const value = action === 'kick' ? i.options.getUser('member').id
      : action === 'limit' ? i.options.getInteger('limit') : i.options.getString('name');
    return controlTemp(i, action, i.member.voice.channelId, value);
  },
};
