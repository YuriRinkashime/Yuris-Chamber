import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { getUserLevelData } from '../../services/leveling/leveling.js';
import { getUserLevelPrefix } from '../../utils/database/keys.js';
import { ExpiringMap } from '../../utils/expiringMap.js';
import { Mutex } from '../../utils/mutex.js';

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

export default {
  data: new SlashCommandBuilder().setName('leaderboard').setDescription('See this server’s XP rankings and your standing')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption(o => o.setName('page').setDescription('Page of 10 members').setMinValue(1)),
  async execute(i) {
    await i.deferReply();
    const rows = await guildRankings(i.client, i.guildId);
    const pages = Math.max(1, Math.ceil(rows.length / 10));
    const page = Math.min(pages, i.options.getInteger('page') ?? 1);
    const start = (page - 1) * 10;
    const mine = rows.findIndex(row => row.id === i.user.id);
    const content = [
      `**XP leaderboard · ${page}/${pages}**`,
      ...rows.slice(start, start + 10).map((row, j) => `**#${start + j + 1}** <@${row.id}> · ${score(row)}`),
      mine < 0 ? 'You · Unranked · Level 0 · 0 XP' : `**You · #${mine + 1}** · ${score(rows[mine])}`,
    ].join('\n');
    return i.editReply({ content, allowedMentions: { parse: [] } });
  },
};
