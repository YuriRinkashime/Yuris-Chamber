import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { buildErrorCard } from '../../utils/componentsV2.js';
import {
  AGENTS, AGENT_KITS, AGENTS_BY_ROLE, BENCHED_MAPS, COMP_MAPS, MAPS, MAP_GUIDES, ROTATION, WEAPONS, choices, pick, shuffle,
} from '../../config/valorant.js';

const weapons = Object.keys(WEAPONS);
const roles = Object.keys(AGENTS_BY_ROLE);
const normalize = value => value.trim().toLowerCase().replaceAll('/', '');

export default {
  data: new SlashCommandBuilder()
    .setName('valorant')
    .setDescription('VALORANT agents, maps, weapons and team ideas')
    .addSubcommand(s => s.setName('agent').setDescription('Look up an agent or roll a random pick')
      .addStringOption(o => o.setName('agent').setDescription('Search all 30 agents').setAutocomplete(true)))
    .addSubcommand(s => s.setName('pool').setDescription('Show the current competitive rotation'))
    .addSubcommand(s => s.setName('map').setDescription('Check a map or roll a random map')
      .addStringOption(o => o.setName('map').setDescription('Map name').addChoices(...choices(MAPS))))
    .addSubcommand(s => s.setName('weapon').setDescription('Look up a weapon or roll a random weapon')
      .addStringOption(o => o.setName('weapon').setDescription('Weapon name').addChoices(...choices(weapons))))
    .addSubcommand(s => s.setName('role').setDescription('Random role'))
    .addSubcommand(s => s.setName('comp').setDescription('Random 5-agent team idea')),

  autocomplete(interaction) {
    const query = normalize(interaction.options.getFocused());
    return choices(AGENTS.filter(name => normalize(name).includes(query)).slice(0, 25));
  },

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const embed = new EmbedBuilder().setColor(0xff4655);
    const show = (title, description) => {
      embed.setTitle(title).setDescription(description);
      return interaction.reply({ embeds: [embed] });
    };

    if (sub === 'pool') {
      embed.addFields({ name: 'Active map callouts', value: COMP_MAPS.map(map => `**${map}** · ${MAP_GUIDES[map]}`).join('\n') });
      return show(`Competitive map pool · ${ROTATION}`,
        `**Active (${COMP_MAPS.length})**\n${COMP_MAPS.join(' · ')}\n\n**Out of rotation (${BENCHED_MAPS.length})**\n${BENCHED_MAPS.join(' · ')}`);
    }
    if (sub === 'role') return show('Random Role', pick(roles));
    if (sub === 'comp') {
      const team = shuffle(AGENTS).slice(0, 5);
      return show('Random Comp', team.map((name, i) => `**${i + 1}.** ${name}`).join('\n'));
    }

    const items = { agent: AGENTS, map: MAPS, weapon: weapons }[sub];
    const query = interaction.options.getString(sub);
    const name = query ? items.find(item => normalize(item) === normalize(query)) : pick(items);
    if (!name) return interaction.reply(buildErrorCard('Unknown selection', `No matching ${sub}.`, 'Choose one from the list.', { ephemeral: true }));
    if (sub === 'agent') {
      const kit = AGENT_KITS[name];
      embed.addFields(
        { name: 'Signature', value: kit.signature },
        { name: 'Ultimate', value: kit.ultimate },
        { name: 'Abilities', value: kit.abilities },
      );
      return show(`${name} · ${ROTATION}`, roles.find(role => AGENTS_BY_ROLE[role].includes(name)));
    }
    if (sub === 'map') {
      const status = COMP_MAPS.includes(name) ? 'Active competitive pool' : 'Out of rotation';
      return show(`${name} · ${ROTATION}`, `**${status}**\n${MAP_GUIDES[name]}`);
    }
    if (WEAPONS[name] === 'Melee') return show(name, 'Melee · Free · Primary slash or secondary stab');
    const { category, credits, mode, magazine, range, damage } = WEAPONS[name];
    const pellet = category === 'Shotgun' || name === 'Shorty' ? ' per pellet' : '';
    return show(`${name} · ${ROTATION}`, [
      `${category} · ${credits.toLocaleString('en-US')}cr · ${mode} · ${magazine}-round magazine`,
      `**Damage${pellet} (0–${range} m)**\n${damage.head} head / ${damage.body} body / ${damage.leg} leg`,
    ].join('\n\n'));
  },
};
