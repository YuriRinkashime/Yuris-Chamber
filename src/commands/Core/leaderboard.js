import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  InteractionContextType,
  SlashCommandBuilder,
} from 'discord.js';
import { getUserLevelData } from '../../services/leveling/leveling.js';
import { getUserLevelPrefix } from '../../utils/database/keys.js';
import { ExpiringMap } from '../../utils/expiringMap.js';
import { Mutex } from '../../utils/mutex.js';
import {
  buildV2Payload,
  createContainer,
  separator,
  textDisplay,
} from '../../utils/componentsV2.js';

export const LEADERBOARD_BUTTON_PREFIX = 'leaderboard';

const rankings = new ExpiringMap(100);

export function guildRankings(client, guildId) {
  return Mutex.runExclusive(`leaderboard:${guildId}`, async () => {
    rankings.sweep();
    const hit = rankings.get(guildId);
    if (hit?.db === client.db) return hit.rows;
    const ids = new Set();
    for (const prefix of [getUserLevelPrefix(guildId), `${guildId}:leveling:users:`, `leveling:${guildId}:`]) {
      for (const key of await client.db.list(prefix)) {
        const id = key.slice(prefix.length);
        if (id && !id.includes(':')) ids.add(id);
      }
    }
    const users = [...ids];
    const rows = [];
    for (let start = 0; start < users.length; start += 20) {
      const batch = await Promise.all(users.slice(start, start + 20).map(async id => {
        const { totalXp, level } = await getUserLevelData(client, guildId, id);
        return { id, totalXp, level };
      }));
      rows.push(...batch.filter(row => row.totalXp || row.level));
    }
    rows.sort((a, b) => b.totalXp - a.totalXp || a.id.localeCompare(b.id));
    rankings.set(guildId, { db: client.db, rows, expiresAt: Date.now() + 60_000 });
    return rows;
  });
}

const score = row => `Level ${row.level} · ${row.totalXp} XP`;

export function buildLeaderboardPaginationRow(page, totalPages) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${LEADERBOARD_BUTTON_PREFIX}:first:1`)
      .setLabel('⏮️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 1),
    new ButtonBuilder()
      .setCustomId(`${LEADERBOARD_BUTTON_PREFIX}:prev:${Math.max(1, page - 1)}`)
      .setLabel('◀️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 1),
    new ButtonBuilder()
      .setCustomId(`${LEADERBOARD_BUTTON_PREFIX}:page:${page}`)
      .setLabel(`Page ${page}/${totalPages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`${LEADERBOARD_BUTTON_PREFIX}:next:${Math.min(totalPages, page + 1)}`)
      .setLabel('▶️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages),
    new ButtonBuilder()
      .setCustomId(`${LEADERBOARD_BUTTON_PREFIX}:last:${totalPages}`)
      .setLabel('⏭️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages),
  );
}

export function buildLeaderboardPayload(rows, userId, requestedPage = 1, { edit = false } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const pages = Math.max(1, Math.ceil(list.length / 10));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(requestedPage) || 1)));
  const start = (page - 1) * 10;
  const slice = list.slice(start, start + 10);
  const mine = list.findIndex(row => row.id === userId);

  const entriesText = slice.length
    ? slice.map((row, j) => `**#${start + j + 1}** <@${row.id}> · ${score(row)}`).join('\n')
    : '*No ranked members yet.*';

  const standingText = mine < 0
    ? '**You** · Unranked · Level 0 · 0 XP'
    : `**You · #${mine + 1}** · ${score(list[mine])}`;

  const parts = [
    textDisplay(`### XP Leaderboard · ${page}/${pages}`, 120),
    separator(),
    textDisplay(entriesText, 2400),
    separator(),
    textDisplay(standingText, 250),
  ];

  if (pages > 1) {
    parts.push(separator(), buildLeaderboardPaginationRow(page, pages));
  }

  const container = createContainer({
    accentColor: 'yuri',
    components: parts,
  });

  return buildV2Payload(container, {
    edit,
    allowedMentions: { parse: [] },
  });
}

export default {
  data: new SlashCommandBuilder().setName('leaderboard').setDescription('See this server’s XP rankings and your standing')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption(o => o.setName('page').setDescription('Page of 10 members').setMinValue(1)),
  async execute(i) {
    await i.deferReply();
    const rows = await guildRankings(i.client, i.guildId);
    const page = i.options.getInteger('page') ?? 1;
    return i.editReply(buildLeaderboardPayload(rows, i.user.id, page));
  },
};
