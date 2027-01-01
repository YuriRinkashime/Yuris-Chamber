import { SlashCommandBuilder } from 'discord.js';
import {
  buildErrorCard,
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
} from '../../utils/componentsV2.js';
import {
  AGENTS,
  AGENT_KITS,
  AGENTS_BY_ROLE,
  BENCHED_MAPS,
  COMP_MAPS,
  MAPS,
  MAP_GUIDES,
  ROTATION,
  WEAPONS,
  choices,
  pick,
  shuffle,
} from '../../config/valorant.js';

const weapons = Object.keys(WEAPONS);
const roles = Object.keys(AGENTS_BY_ROLE);
const normalize = value => value.trim().toLowerCase().replaceAll('/', '');

const ROLE_ICONS = Object.freeze({
  Duelist: '⚔️',
  Initiator: '⚡',
  Controller: '🌫️',
  Sentinel: '🛡️',
});

export function buildValorantCard({ accentColor = 'valorant', title, subtitle = null, sections = [], footer = `BANORANT CAFE · VALORANT Reference (${ROTATION})` }) {
  const parts = [
    textDisplay(subtitle ? `### ${title}\n${subtitle}` : `### ${title}`, 400),
  ];

  for (const block of sections) {
    if (!block) continue;
    parts.push(separator(), textDisplay(block, 1600));
  }

  parts.push(separator(), textDisplay(`-# ${footer}`, 160));

  return buildV2Payload(
    createContainer({
      accentColor,
      components: parts,
    }),
    { allowedMentions: { parse: [] } },
  );
}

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

    if (sub === 'pool') {
      const payload = buildValorantCard({
        accentColor: 'valorant',
        title: `🏆 Competitive Map Pool · ${ROTATION}`,
        subtitle: `**Active (${COMP_MAPS.length})**\n${COMP_MAPS.join(' · ')}\n\n**Out of rotation (${BENCHED_MAPS.length})**\n${BENCHED_MAPS.join(' · ')}`,
        sections: [
          `**Active Map Callouts**\n${COMP_MAPS.map(map => `**${map}** · ${MAP_GUIDES[map]}`).join('\n')}`,
        ],
      });
      return interaction.reply(payload);
    }

    if (sub === 'role') {
      const chosen = pick(roles);
      return interaction.reply(buildValorantCard({
        accentColor: 'valorant',
        title: '🎲 Random Role',
        subtitle: `${ROLE_ICONS[chosen] || '🎯'} **${chosen}**`,
      }));
    }

    if (sub === 'comp') {
      const team = shuffle(AGENTS).slice(0, 5);
      return interaction.reply(buildValorantCard({
        accentColor: 'valorant',
        title: '🎲 Random 5-Agent Comp',
        sections: [
          team.map((name, i) => {
            const role = roles.find(r => AGENTS_BY_ROLE[r].includes(name)) || '';
            return `**${i + 1}.** **${name}**${role ? ` · ${role}` : ''}`;
          }).join('\n'),
        ],
      }));
    }

    const items = { agent: AGENTS, map: MAPS, weapon: weapons }[sub];
    const query = interaction.options.getString(sub);
    const name = query ? items.find(item => normalize(item) === normalize(query)) : pick(items);
    if (!name) {
      return interaction.reply(
        buildErrorCard('Unknown selection', `No matching ${sub}.`, 'Choose one from the list.', { ephemeral: true }),
      );
    }

    if (sub === 'agent') {
      const role = roles.find(r => AGENTS_BY_ROLE[r].includes(name)) || 'Agent';
      const kit = AGENT_KITS[name];
      return interaction.reply(buildValorantCard({
        accentColor: 'valorant',
        title: `🎯 ${name} · ${ROTATION}`,
        subtitle: `${ROLE_ICONS[role] || '🎯'} **${role}**`,
        sections: [
          [
            `**Signature:** ${kit.signature}`,
            `**Ultimate:** ${kit.ultimate}`,
            `**Abilities:** ${kit.abilities}`,
          ].join('\n'),
        ],
      }));
    }

    if (sub === 'map') {
      const active = COMP_MAPS.includes(name);
      const status = active ? '🟢 Active competitive pool' : '⚪ Out of rotation';
      return interaction.reply(buildValorantCard({
        accentColor: active ? 'success' : 'muted',
        title: `🗺️ ${name} · ${ROTATION}`,
        subtitle: `**${status}**`,
        sections: [
          `**Callouts & Sites**\n${MAP_GUIDES[name]}`,
        ],
      }));
    }

    if (WEAPONS[name] === 'Melee') {
      return interaction.reply(buildValorantCard({
        accentColor: 'valorant',
        title: `🔪 ${name} · ${ROTATION}`,
        subtitle: 'Melee · **Free** · Primary slash or secondary stab',
      }));
    }

    const { category, credits, mode, magazine, range, damage } = WEAPONS[name];
    const pellet = category === 'Shotgun' || name === 'Shorty' ? ' per pellet' : '';
    return interaction.reply(buildValorantCard({
      accentColor: 'valorant',
      title: `🔫 ${name} · ${ROTATION}`,
      subtitle: `${category} · **${credits.toLocaleString('en-US')}cr** · ${mode} · ${magazine}-round magazine`,
      sections: [
        `**Damage${pellet} (0–${range} m)**\n${damage.head} head / ${damage.body} body / ${damage.leg} leg`,
      ],
    }));
  },
};
