import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { riotOptions, withRiotAccount } from '../../services/rankLinkService.js';

export default {
  data: riotOptions(new SlashCommandBuilder().setName('valostats')
    .setDescription('Show rank, account level and the last five matches for a Riot ID')
    .setContexts(InteractionContextType.Guild), false),
  execute: i => withRiotAccount(i, 'stats'),
};
