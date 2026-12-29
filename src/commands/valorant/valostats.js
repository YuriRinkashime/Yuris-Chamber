import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { riotOptions, withRiotAccount } from '../../services/rankLinkService.js';
import {
  buildV2Payload,
  createContainer,
  isValidHttpsUrl,
  section,
  separator,
  textDisplay,
  thumbnail,
  truncateText,
} from '../../utils/componentsV2.js';

export function buildValoStatsPayload({ profile, account, mmr, matchSummary }) {
  const displayName = truncateText(`${profile.name}#${profile.tag}`, 80);
  const region = String(profile.region || 'ap').toUpperCase();
  const platform = String(profile.platform || 'pc').toUpperCase();
  const level = account?.account_level ?? '—';
  const currentRank = mmr?.current?.tier?.name ?? '—';
  const currentRr = mmr?.current?.rr ?? '—';
  const peakRank = mmr?.peak?.tier?.name ?? '—';

  const headerText = `### ${displayName}\n**Region:** ${region} · **Platform:** ${platform} · **Level ${level}**`;
  const cardUrl = account?.card?.small;
  const headerBlock = isValidHttpsUrl(cardUrl)
    ? section([headerText], thumbnail(cardUrl, displayName))
    : textDisplay(headerText, 300);

  const rankBlock = textDisplay(
    `**Current Rank:** ${currentRank} · **${currentRr} RR**\n**Peak Rank:** ${peakRank}`,
    300,
  );

  let matchBlockText;
  if (matchSummary?.error) {
    matchBlockText = `**Recent Matches**\nRecent matches unavailable. ${truncateText(matchSummary.error, 200)}`;
  } else if (matchSummary?.results?.length) {
    const { results, wins, losses, kills, deaths, assists, entries = [] } = matchSummary;
    const kd = deaths > 0 ? (kills / deaths).toFixed(2) : kills.toFixed(2);
    const lines = [
      `**Recent ${results.length} Matches**`,
      `${results.join(' ')} · **${wins}W ${losses}L**`,
      `K/D/A **${kills}/${deaths}/${assists}** · K/D **${kd}**`,
    ];
    if (Array.isArray(entries) && entries.length) {
      for (const entry of entries.slice(0, 5)) {
        const map = truncateText(entry.map || 'Unknown', 24);
        const agent = truncateText(entry.agent || 'Unknown', 24);
        lines.push(`\`${entry.outcome}\` **${map}** · ${agent} · ${entry.kills}/${entry.deaths}/${entry.assists}`);
      }
    }
    matchBlockText = lines.join('\n');
  } else {
    matchBlockText = '**Recent Matches**\nNo recent matches.';
  }

  const container = createContainer({
    accentColor: 'valorant',
    components: [
      headerBlock,
      separator(),
      rankBlock,
      separator(),
      textDisplay(matchBlockText, 900),
    ],
  });

  return buildV2Payload(container, {
    edit: true,
    allowedMentions: { parse: [] },
  });
}

export default {
  data: riotOptions(new SlashCommandBuilder().setName('valostats')
    .setDescription('Show rank, account level and the last five matches for a Riot ID')
    .setContexts(InteractionContextType.Guild), false),
  execute: (i) => withRiotAccount(i, 'stats', { formatStats: buildValoStatsPayload }),
};
