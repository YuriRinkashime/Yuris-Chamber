import { choices, RANKS } from '../../config/valorant.js';
import { ChannelType, InteractionContextType, SlashCommandBuilder } from 'discord.js';
import {
  configureRankAutoSync,
  configureRankRole,
  postRankHubPanel,
  riotOptions,
  withRiotAccount,
} from '../../services/rankLinkService.js';

export default {
  data: new SlashCommandBuilder()
    .setName('ranklink')
    .setDescription('Manage linked Riot IDs, Rank Hub panel, and auto-sync')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      riotOptions(s.setName('link').setDescription('Link your Riot ID and apply your current rank role'), true),
    )
    .addSubcommand((s) =>
      s.setName('sync').setDescription('Refresh your rank role once every 15 minutes'),
    )
    .addSubcommand((s) =>
      s.setName('unlink').setDescription('Forget your Riot ID on this server'),
    )
    .addSubcommand((s) =>
      s.setName('view').setDescription('See your saved Riot ID and rank'),
    )
    .addSubcommand(s => s.setName('setrole').setDescription('Map a VALORANT tier to a server role (Manage Server)')
      .addStringOption(o => o.setName('tier').setDescription('VALORANT tier').setRequired(true).addChoices(...choices(RANKS)))
      .addRoleOption(o => o.setName('role').setDescription('Rank role').setRequired(true)))
    .addSubcommand(s => s.setName('roles').setDescription('Show rank role mappings and name matches (Manage Server)'))
    .addSubcommand((s) =>
      s
        .setName('panel')
        .setDescription('Post the interactive Rank Hub panel (Manage Server)')
        .addChannelOption((o) =>
          o
            .setName('channel')
            .setDescription('Channel to post the Rank Hub panel in (defaults to current)')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(false),
        ),
    )
    .addSubcommand((s) =>
      s
        .setName('autosync')
        .setDescription('Toggle scheduled background rank auto-sync (Manage Server)')
        .addBooleanOption((o) =>
          o
            .setName('enabled')
            .setDescription('Enable periodic background rank role syncing')
            .setRequired(true),
        ),
    ),

  execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'setrole' || sub === 'roles') return configureRankRole(interaction, sub);
    if (sub === 'panel') return postRankHubPanel(interaction);
    if (sub === 'autosync') return configureRankAutoSync(interaction);
    return withRiotAccount(interaction, sub);
  },
};
