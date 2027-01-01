import { ActionRowBuilder, ButtonBuilder, ButtonStyle, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { ExpiringMap } from '../../utils/expiringMap.js';
import { buildErrorCard, buildV2Payload, createContainer, separator, textDisplay } from '../../utils/componentsV2.js';
import { rankTier } from '../../services/rankRoles.js';
import { COMP_MAPS, MAPS, RANKS, pick, shuffle } from '../../config/valorant.js';

export function mapPool(pool, exclude = '') {
  const omitted = exclude.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (omitted.some(name => !MAPS.some(map => map.toLowerCase() === name))) return null;
  return (pool === 'all' ? MAPS : COMP_MAPS).filter(map => !omitted.includes(map.toLowerCase()));
}

function rankWeight(member) {
  const roles = [...member.roles.cache.values()];
  return Math.max(0, ...roles.map(role => RANKS.indexOf(rankTier(role.name))));
}

function roster(members, ranked) {
  return members.map(member => ({ id: member.id, weight: ranked ? rankWeight(member) : 0 }));
}

export function splitTeams(members, ranked = false) {
  return draftTeams(roster(members, ranked), ranked);
}

export function draftTeams(roster, ranked) {
  const players = shuffle(roster);
  // Shuffle first so equal ranks never depend on voice join or mention order.
  if (ranked) players.sort((a, b) => b.weight - a.weight);
  const teams = [[], []];
  const totals = [0, 0];
  for (const player of players) {
    const side = teams[0].length === teams[1].length
      ? Number(totals[0] > totals[1])
      : Number(teams[0].length > teams[1].length);
    teams[side].push(player.id);
    totals[side] += player.weight;
  }
  return teams;
}

async function makeTeams(interaction) {
  const { options, guild } = interaction;
  const mentions = options.getString('players');
  const ranked = options.getBoolean('ranked') ?? false;
  const deny = detail => interaction.reply(buildErrorCard('Cannot draft teams', detail, 'Try /scrim teams with 2–40 members.', { ephemeral: true }));
  let ids;
  if (mentions) {
    ids = [...new Set(Array.from(mentions.matchAll(/<@!?(\d{17,20})>/g), match => match[1]))];
    if (mentions.replace(/<@!?\d{17,20}>|[\s,]/g, '')) return deny('Use a list of user mentions only.');
  } else {
    const channel = interaction.member.voice?.channel;
    if (!channel) return deny('Join a voice channel or supply a list of player mentions.');
    ids = [...guild.voiceStates.cache.values()].filter(state => state.channelId === channel.id).map(state => state.id);
  }
  if (ids.length < 2 || ids.length > 40) return deny('Choose between 2 and 40 distinct members.');
  await interaction.deferReply();
  const missing = ids.filter(id => !guild.members.cache.has(id));
  const fetched = missing.length ? await guild.members.fetch({ user: missing }) : new Map();
  const members = ids.map(id => guild.members.cache.get(id) ?? fetched.get(id));
  if (members.includes(undefined)) return interaction.editReply(buildErrorCard('Missing players', 'Some players could not be found in this server.', 'Select current members and retry /scrim teams.'));
  const humans = members.filter(member => !member.user.bot);
  if (humans.length < 2) return interaction.editReply(buildErrorCard('Too few players', 'At least two human players are needed.', 'Invite another member to voice or list players explicitly.'));
  const players = roster(humans, ranked);
  const draft = {
    id: interaction.id, creator: interaction.user.id, guildId: interaction.guildId,
    players, ranked, teams: draftTeams(players, ranked), expiresAt: Date.now() + 30 * 60_000,
  };
  drafts.set(draft.id, draft);
  return interaction.editReply(draftCard(draft));
}

export const drafts = new ExpiringMap(250);

export function coinflip() {
  const [attack, defense] = shuffle(['Team A', 'Team B']);
  return `**Attack** · ${attack}\n**Defense** · ${defense}\n**First Ban** · ${defense}`;
}

export function draftCard(draft) {
  const actions = [['reroll', 'Reroll Teams'], ['map', 'Pick Random Map'], ['flip', 'Coinflip']];
  const row = new ActionRowBuilder().addComponents(actions.map(([action, label]) =>
    new ButtonBuilder().setCustomId(`scrim:${action}:${draft.id}`).setLabel(label)
      .setStyle(action === 'reroll' ? ButtonStyle.Primary : ButtonStyle.Secondary)));
  const teams = draft.teams.map((team, index) =>
    textDisplay(`**Team ${index ? 'B' : 'A'} · ${team.length}**\n${team.map(id => `<@${id}>`).join('\n')}`));
  return buildV2Payload(createContainer({
    components: [
      textDisplay(`### Scrim teams · ${draft.ranked ? 'Rank roles' : 'Random'}\nHosted by <@${draft.creator}>`),
      draft.ranked && textDisplay('-# Missing rank roles count as Unranked.'),
      separator(), ...teams, separator(),
      draft.map && textDisplay(`**Map** · ${draft.map}`),
      draft.sides && textDisplay(draft.sides),
      row, textDisplay(`-# Creator or Manage Server · Expires <t:${Math.floor(draft.expiresAt / 1000)}:R>`),
    ],
  }), { edit: true, allowedMentions: { parse: [] } });
}

export default {
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('scrim').setDescription('Organize a BANORANT PH scrim')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand(s => s.setName('map').setDescription('Roll a scrim map')
      .addStringOption(o => o.setName('pool').setDescription('Map pool (default competitive)')
        .addChoices({ name: 'Competitive', value: 'comp' }, { name: 'All maps', value: 'all' }))
      .addStringOption(o => o.setName('exclude').setDescription('Map names separated by spaces or commas').setMaxLength(200)))
    .addSubcommand(s => s.setName('teams').setDescription('Split your voice channel or a player list into teams')
      .addStringOption(o => o.setName('players').setDescription('Paste user mentions to override voice channel members').setMaxLength(1000))
      .addBooleanOption(o => o.setName('ranked').setDescription('Balance by server rank roles instead of random teams')))
    .addSubcommand(s => s.setName('coinflip').setDescription('Assign starting sides and first ban')),

  async execute(interaction) {
    if (!interaction.guildId) return interaction.reply({ content: 'Use this command in a server.', flags: MessageFlags.Ephemeral });
    const { options } = interaction;
    const sub = options.getSubcommand();
    if (sub === 'teams') return makeTeams(interaction);
    if (sub === 'map') {
      const pool = options.getString('pool') ?? 'comp';
      const maps = mapPool(pool, options.getString('exclude') ?? '');
      if (!maps?.length) return interaction.reply({
        content: maps ? 'No maps left in this pool.' : 'Unknown map in the exclusion list. Check /valorant pool.',
        flags: MessageFlags.Ephemeral,
      });
      return interaction.reply(`**${pick(maps)}** · ${pool === 'all' ? 'All maps' : 'Competitive pool'}`);
    }
    return interaction.reply(coinflip());
  },
};
