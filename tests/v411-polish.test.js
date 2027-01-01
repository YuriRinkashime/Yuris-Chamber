import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, MessageFlags, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { createValorantApi, summarizeStoredMatches } from '../src/services/valorantApi.js';
import { buildValoStatsPayload } from '../src/commands/valorant/valostats.js';
import ranklink from '../src/commands/valorant/ranklink.js';
import { RANK_SYNC_COOLDOWN_MS } from '../src/services/rankLinkService.js';
import {
  FETCH_FAILED_MESSAGE,
  NO_LYRICS_MESSAGE,
  cleanTrackTitle,
  fetchLyrics,
} from '../src/music/lyricsService.js';
import musicControlButtons from '../src/interactions/buttons/music/musicControls.js';
import { MUSIC_BUTTON_IDS } from '../src/music/controlPanel.js';
import { checkServer } from '../src/services/serverAudit.js';
import { MemoryStorage } from '../src/utils/memoryStorage.js';
import { getRankLinkKey, getRankSyncKey } from '../src/utils/database/keys.js';
import { extractV2Text } from '../src/utils/componentsV2.js';

const perms = (...bits) => new PermissionsBitField(bits);

test('v4.1.1 | valorantApi uses compact stored-matches endpoint, parses meta/stats/teams, and handles empty arrays', async () => {
  const urls = [];
  const sampleStoredMatches = [
    {
      meta: { map: { id: 'm1', name: 'Haven' }, mode: 'Competitive' },
      stats: { puuid: 'puuid-1', team: 'Red', character: { id: 'c1', name: 'Jett' }, kills: 24, deaths: 12, assists: 5 },
      teams: { red: 13, blue: 8 },
    },
    {
      meta: { map: { id: 'm2', name: 'Corrode' }, mode: 'Competitive' },
      stats: { puuid: 'puuid-1', team: 'Blue', character: { id: 'c2', name: 'Miks' }, kills: 15, deaths: 17, assists: 9 },
      teams: { red: 13, blue: 10 },
    },
    {
      meta: { map: { id: 'm3', name: 'Summit' }, mode: 'Competitive' },
      stats: { puuid: 'puuid-1', team: 'Red', character: { id: 'c3', name: 'Hush' }, kills: 18, deaths: 18, assists: 4 },
      teams: { red: 12, blue: 12 },
    },
  ];

  const api = createValorantApi({
    key: 'test-key',
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (String(url).includes('/empty-puuid')) {
        return Response.json({ data: [] });
      }
      if (String(url).includes('/huge-puuid')) {
        return new Response(new Uint8Array(256 * 1024 + 1));
      }
      return Response.json({ data: sampleStoredMatches });
    },
  });

  const rawMatches = await api.matches({ puuid: 'puuid-1', region: 'ap' });
  assert.equal(urls[0], 'https://api.henrikdev.xyz/valorant/v1/by-puuid/stored-matches/ap/puuid-1?size=5');
  assert.equal(rawMatches.length, 3);

  const summary = summarizeStoredMatches(rawMatches);
  assert.deepEqual(summary.results, ['W', 'L', '–']);
  assert.equal(summary.wins, 1);
  assert.equal(summary.losses, 1);
  assert.equal(summary.draws, 1);
  assert.equal(summary.kills, 57);
  assert.equal(summary.deaths, 47);
  assert.equal(summary.assists, 18);
  assert.deepEqual(summary.entries, [
    { outcome: 'W', map: 'Haven', agent: 'Jett', kills: 24, deaths: 12, assists: 5 },
    { outcome: 'L', map: 'Corrode', agent: 'Miks', kills: 15, deaths: 17, assists: 9 },
    { outcome: '–', map: 'Summit', agent: 'Hush', kills: 18, deaths: 18, assists: 4 },
  ]);

  const rendered = buildValoStatsPayload({
    profile: { name: 'Yuri', tag: 'PH', region: 'ap', platform: 'pc' },
    account: { account_level: 120 },
    mmr: { current: { tier: { name: 'Diamond 2' }, rr: 55 }, peak: { tier: { name: 'Ascendant 1' } } },
    matchSummary: summary,
  });
  const text = extractV2Text(rendered);
  assert.match(text, /W L – · \*\*1W 1L\*\*/);
  assert.match(text, /`W` \*\*Haven\*\* · Jett · 24\/12\/5/);
  assert.match(text, /`L` \*\*Corrode\*\* · Miks · 15\/17\/9/);
  assert.match(text, /`–` \*\*Summit\*\* · Hush · 18\/18\/4/);

  // Empty stored-matches array renders cleanly
  const emptyRaw = await api.matches({ puuid: 'empty-puuid', region: 'ap' });
  assert.deepEqual(emptyRaw, []);
  const emptySummary = summarizeStoredMatches(emptyRaw);
  assert.deepEqual(emptySummary.results, []);
  assert.deepEqual(emptySummary.entries, []);
  const emptyPayload = buildValoStatsPayload({
    profile: { name: 'NewPlayer', tag: 'PH', region: 'ap', platform: 'pc' },
    account: { account_level: 1 },
    mmr: { current: { tier: { name: 'Unranked' }, rr: 0 }, peak: { tier: { name: 'Unranked' } } },
    matchSummary: emptySummary,
  });
  assert.match(extractV2Text(emptyPayload), /No recent matches\./);

  // 256 KB response guard stays enforced on stored-matches
  await assert.rejects(api.matches({ puuid: 'huge-puuid', region: 'ap' }), /too large/);
});

test('v4.1.1 | rankLinkService allows immediate /ranklink sync after /ranklink link, then enforces 15m cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 5_000 });

  const db = new MemoryStorage();
  const me = { id: 'bot', permissions: perms(P.ManageRoles), roles: { highest: { position: 10 } } };
  const targetRole = { id: 'role-gold', name: 'Gold', position: 3, managed: false, permissions: perms() };
  const guild = {
    id: 'guild-1',
    name: 'Test Guild',
    members: { me },
    roles: { cache: new Collection([[targetRole.id, targetRole]]) },
  };
  const member = {
    id: 'user-1',
    user: { id: 'user-1', bot: false },
    roles: { cache: new Collection(), add: mock.fn(async id => member.roles.cache.set(id, targetRole)), remove: mock.fn(async () => {}) },
  };
  const client = {
    db,
    valorantApi: createValorantApi({
      key: 'test-key',
      fetchImpl: async (url) => {
        if (String(url).includes('/account/')) {
          return Response.json({ data: { name: 'Yuri', tag: 'PH', puuid: 'puuid-abc', account_level: 90 } });
        }
        return Response.json({ data: { puuid: 'puuid-abc', current: { tier: { name: 'Gold 3' }, rr: 72 } } });
      },
    }),
  };

  const makeInteraction = (subcommand, args = {}) => ({
    guild,
    guildId: guild.id,
    client,
    user: member.user,
    member,
    options: {
      getSubcommand: () => subcommand,
      getString: (k) => args[k] ?? null,
    },
    async deferReply(payload) { this.deferred = true; this.flags = payload?.flags; },
    async editReply(payload) { return payload; },
  });

  // 1. /ranklink link must NOT trigger cooldown or set lastSyncedAt
  const linkRes = await ranklink.execute(makeInteraction('link', { riot_id: 'Yuri#PH', region: 'ap', platform: 'pc' }));
  assert.match(linkRes.content, /Linked \*\*Yuri#PH\*\*/);
  assert.equal(await db.get(getRankSyncKey(member.id)), null);
  const linkedRecord = await db.get(getRankLinkKey(guild.id, member.id));
  assert.equal(linkedRecord.lastSyncedAt, undefined);

  assert.equal(member.roles.add.mock.callCount(), 1);
  assert.ok(member.roles.cache.has(targetRole.id));

  // 2. Immediate /ranklink sync (0ms later) succeeds and records lastSyncedAt + cooldown
  const firstSync = await ranklink.execute(makeInteraction('sync'));
  assert.match(firstSync.content, /Synced \*\*Yuri#PH\*\* · Gold 3/);
  assert.equal(member.roles.add.mock.callCount(), 1);
  assert.equal(member.roles.add.mock.calls[0].arguments[0], targetRole.id);
  const syncedRecord = await db.get(getRankLinkKey(guild.id, member.id));
  assert.equal(syncedRecord.lastSyncedAt, 5_000);
  assert.equal(await db.get(getRankSyncKey(member.id)), 5_000 + RANK_SYNC_COOLDOWN_MS);

  // 3. Second immediate /ranklink sync hits the 15-minute cooldown
  const secondSync = await ranklink.execute(makeInteraction('sync'));
  assert.match(secondSync.content, /cooldown/i);
  assert.equal(member.roles.add.mock.callCount(), 1);

  // 4. After 15 minutes, sync works again
  t.mock.timers.tick(RANK_SYNC_COOLDOWN_MS);
  const thirdSync = await ranklink.execute(makeInteraction('sync'));
  assert.match(thirdSync.content, /Synced \*\*Yuri#PH\*\*/);
});

test('v4.1.1 | lyricsService strips live/session tags, handles Title - Artist fallback, and separates 404 vs network failures', async () => {
  assert.equal(cleanTrackTitle('Multo - Cup of Joe (Live at The Cozy Cove)'), 'Multo - Cup of Joe');
  assert.equal(cleanTrackTitle('Leaves - Ben&Ben (Official Lyric Video) [Lyrics] | Wish 107.5 Bus'), 'Leaves - Ben&Ben');
  assert.equal(cleanTrackTitle('Ere (Live at The Cozy Cove) | Nine Degrees North'), 'Ere');

  // Title - Artist with session channel uploader ("Nine Degrees North")
  const urls = [];
  const swappedResult = await fetchLyrics({
    title: 'Multo - Cup of Joe (Live at The Cozy Cove)',
    author: 'Nine Degrees North',
    durationSec: 275,
    fetchImpl: async (url) => {
      const str = String(url);
      urls.push(str);
      // Should omit studio duration on live session tags
      assert.doesNotMatch(str, /duration=/);
      assert.doesNotMatch(str, /Nine\+Degrees\+North/);
      if (str.includes('track_name=Multo') && str.includes('artist_name=Cup+of+Joe')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify({
            trackName: 'Multo',
            artistName: 'Cup of Joe',
            plainLyrics: 'Hindi na makalaya',
          }),
        };
      }
      return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
    },
  });
  assert.equal(swappedResult.found, true);
  assert.equal(swappedResult.title, 'Multo');
  assert.equal(swappedResult.artist, 'Cup of Joe');
  assert.equal(urls.length, 2);

  // Non-dash title with channel uploader falls back to title-only /api/search
  const titleOnlyUrls = [];
  const titleOnlyResult = await fetchLyrics({
    title: 'Multo (Live at The Cozy Cove) | Wish 107.5 Bus',
    author: 'Nine Degrees North',
    fetchImpl: async (url) => {
      const str = String(url);
      titleOnlyUrls.push(str);
      if (str.endsWith('/search?q=Multo')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => JSON.stringify([
            { trackName: 'Multo', artistName: 'Cup of Joe', plainLyrics: 'Hindi na makalaya' },
          ]),
        };
      }
      if (str.includes('/api/get')) {
        return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
      }
      return { ok: true, status: 200, headers: new Headers(), text: async () => '[]' };
    },
  });
  assert.equal(titleOnlyResult.found, true);
  assert.ok(titleOnlyUrls.some((u) => u.endsWith('/search?q=Multo')));

  // HTTP 404 + empty search returns NO_LYRICS_MESSAGE (not an error)
  const notFound = await fetchLyrics({
    title: 'Unknown Track',
    author: 'Nobody',
    fetchImpl: async (url) => (String(url).includes('/api/get')
      ? { ok: false, status: 404, headers: new Headers(), text: async () => '' }
      : { ok: true, status: 200, headers: new Headers(), text: async () => '[]' }),
  });
  assert.equal(notFound.found, false);
  assert.equal(notFound.notFound, true);
  assert.equal(notFound.reason, NO_LYRICS_MESSAGE);

  // Network error throws LYRICS_NETWORK_ERROR and 5xx throws LYRICS_HTTP_ERROR
  await assert.rejects(
    () => fetchLyrics({
      title: 'Any Song',
      author: 'Any Artist',
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
    }),
    (err) => err.code === 'LYRICS_NETWORK_ERROR' && err.message === FETCH_FAILED_MESSAGE,
  );

  await assert.rejects(
    () => fetchLyrics({
      title: 'Any Song',
      author: 'Any Artist',
      fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers(), text: async () => '' }),
    }),
    (err) => err.code === 'LYRICS_HTTP_ERROR' && err.status === 503,
  );

  // music_lyrics button distinguishes 404/empty search from network/5xx/timeout errors
  const lyricsButton = musicControlButtons.find((b) => b.name === MUSIC_BUTTON_IDS.LYRICS);
  const runButtonWithFetch = async (fetchImpl) => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      let edited;
      const player = {
        voiceChannelId: 'vc1',
        queue: { current: { info: { title: 'Test Song', author: 'Test Artist', duration: 180_000 } } },
      };
      const interaction = {
        guildId: 'g1',
        user: { id: 'u1' },
        member: { id: 'u1', voice: { channelId: 'vc1' }, roles: { cache: new Set() }, permissions: perms() },
        client: {
          db: new MemoryStorage(),
          music: {
            configured: true,
            useable: true,
            getPlayer: () => player,
          },
        },
        async deferReply(p) { this.deferred = true; this.flags = p?.flags; },
        async editReply(p) { edited = p; return p; },
        async reply(p) { edited = p; return p; },
      };
      await lyricsButton.execute(interaction);
      assert.equal(interaction.flags, MessageFlags.Ephemeral);
      return edited;
    } finally {
      globalThis.fetch = origFetch;
    }
  };

  const notFoundReply = await runButtonWithFetch(async (url) => (String(url).includes('/api/get')
    ? { ok: false, status: 404, headers: new Headers(), text: async () => '' }
    : { ok: true, status: 200, headers: new Headers(), text: async () => '[]' }));
  assert.equal(notFoundReply.content, 'No lyrics found for this track.');

  const networkReply = await runButtonWithFetch(async () => { throw new TypeError('network down'); });
  assert.equal(networkReply.content, 'Could not fetch lyrics right now.');

  const serverErrorReply = await runButtonWithFetch(async () => ({
    ok: false, status: 502, headers: new Headers(), text: async () => '',
  }));
  assert.equal(serverErrorReply.content, 'Could not fetch lyrics right now.');
});

test('v4.1.1 | serverAudit uses actual guild.name and omits removed applications logging check', async () => {
  const me = { id: 'bot', permissions: perms(P.Administrator), roles: { highest: { position: 10 } } };
  const guild = {
    id: 'guild-custom',
    name: 'Radiant Lounge PH',
    members: { me },
    roles: { cache: new Collection() },
    channels: { cache: new Collection() },
    autoModerationRules: { fetch: async () => ({ size: 1 }) },
  };
  const client = { db: new MemoryStorage() };

  const result = await checkServer({ guild, client }, { logging: { enabled: true, channels: {} } });
  assert.match(result.content, /^\*\*Radiant Lounge PH · Server audit\*\*/);
  assert.doesNotMatch(result.content, /BANORANT PH/);
  assert.match(result.content, /Logging · audit/);
  assert.match(result.content, /Logging · reports/);
  assert.doesNotMatch(result.content, /Logging · applications/);
});
