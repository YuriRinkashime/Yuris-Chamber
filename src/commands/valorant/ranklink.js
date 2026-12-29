import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { riotOptions, withRiotAccount } from '../../services/rankLinkService.js';

export default {
  data: new SlashCommandBuilder().setName('ranklink').setDescription('Manage your linked Riot ID for this server')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(s => riotOptions(s.setName('link').setDescription('Save your public Riot ID for this server'), true))
    .addSubcommand(s => s.setName('sync').setDescription('Refresh your rank role once every 15 minutes'))
    .addSubcommand(s => s.setName('unlink').setDescription('Forget your Riot ID on this server'))
    .addSubcommand(s => s.setName('view').setDescription('See your saved Riot ID and rank')),
  execute: i => withRiotAccount(i, i.options.getSubcommand()),
};
