import { valorantEnv } from '../config/env.js';
import { ExpiringMap } from '../utils/expiringMap.js';

const MAX_BYTES = 256 * 1024;
const MINUTE = 60_000;
const encode = encodeURIComponent;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

export class ValorantError extends Error {
  constructor(message, { status = null, rateLimited = false } = {}) {
    super(message);
    this.status = status;
    this.rateLimited = Boolean(rateLimited || status === 429);
  }
}

function readTeamValue(teams, key) {
  if (!teams || typeof teams !== 'object' || !key) return undefined;
  if (key in teams) return teams[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(teams)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

export function summarizeStoredMatches(matches) {
  const summary = {
    wins: 0,
    losses: 0,
    draws: 0,
    kills: 0,
    deaths: 0,
    assists: 0,
    results: [],
    entries: [],
    error: null,
  };
  if (!Array.isArray(matches) || matches.length === 0) return summary;

  for (const match of matches.slice(0, 5)) {
    const stats = match?.stats;
    if (!stats || typeof stats !== 'object') continue;

    const teamKey = typeof stats.team === 'string' ? stats.team.toLowerCase() : null;
    const teams = match?.teams;
    let outcome = '–';
    if (teamKey && teams && typeof teams === 'object') {
      const myTeam = readTeamValue(teams, teamKey);
      const otherKey = teamKey === 'red' ? 'blue' : teamKey === 'blue' ? 'red' : null;
      const oppTeam = otherKey ? readTeamValue(teams, otherKey) : undefined;
      if (typeof myTeam === 'number' && typeof oppTeam === 'number') {
        if (myTeam > oppTeam) {
          outcome = 'W';
          summary.wins++;
        } else if (myTeam < oppTeam) {
          outcome = 'L';
          summary.losses++;
        } else {
          summary.draws++;
        }
      } else if (myTeam && typeof myTeam === 'object') {
        if (myTeam.has_won === true) {
          outcome = 'W';
          summary.wins++;
        } else if (myTeam.has_won === false && (myTeam.rounds_won == null || myTeam.rounds_won !== myTeam.rounds_lost)) {
          outcome = 'L';
          summary.losses++;
        } else {
          summary.draws++;
        }
      }
    }

    const kills = Number.isFinite(Number(stats.kills)) ? Number(stats.kills) : 0;
    const deaths = Number.isFinite(Number(stats.deaths)) ? Number(stats.deaths) : 0;
    const assists = Number.isFinite(Number(stats.assists)) ? Number(stats.assists) : 0;
    const map = (typeof match?.meta?.map === 'string' ? match.meta.map : match?.meta?.map?.name) || 'Unknown';
    const agent = (typeof stats.character === 'string' ? stats.character : stats.character?.name) || 'Unknown';

    summary.results.push(outcome);
    summary.kills += kills;
    summary.deaths += deaths;
    summary.assists += assists;
    summary.entries.push({ outcome, map, agent, kills, deaths, assists });
  }

  return summary;
}

async function readBody(response, png, matches) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    throw new ValorantError('The VALORANT response was too large.');
  }
  if (png && !/^image\/png(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    throw new ValorantError('Preview unavailable.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new ValorantError('The VALORANT response was too large.');
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks, size);
  if (png) {
    if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE) || buffer.toString('ascii', 12, 16) !== 'IHDR'
        || buffer.toString('ascii', size - 8, size - 4) !== 'IEND') {
      throw new ValorantError('Preview unavailable.');
    }
    return buffer;
  }
  const { data } = JSON.parse(buffer.toString('utf8'));
  if (matches ? !Array.isArray(data) : !data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ValorantError('VALORANT returned incomplete data.');
  }
  return data;
}

export function createValorantApi({ key, region = 'ap', fetchImpl = globalThis.fetch }) {
  const cache = new ExpiringMap(300);
  const pending = new Map();
  const starts = [];
  let blockedUntil = 0;

  async function fetchData(path, png) {
    const now = Date.now();
    while (starts.length && starts[0] <= now - MINUTE) starts.shift();
    const retryAt = Math.max(blockedUntil, starts.length >= 24 ? starts[0] + MINUTE : 0);
    if (retryAt > now) {
      throw new ValorantError(
        `VALORANT rate limit. Retry in ${Math.ceil((retryAt - now) / 1000)}s.`,
        { status: 429, rateLimited: true },
      );
    }
    starts.push(now);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetchImpl(`https://api.henrikdev.xyz/valorant/${path}`, {
        headers: { Authorization: key }, signal: controller.signal, redirect: 'error',
      });
      if (response.status === 404) {
        throw new ValorantError('No VALORANT data found. Check your Riot ID, region and platform.', { status: 404 });
      }
      if (response.status === 429) {
        const received = Date.now();
        const retry = response.headers.get('Retry-After');
        const reset = Number(response.headers.get('X-Ratelimit-Reset'));
        const delay = retry
          ? (Number.isFinite(Number(retry)) ? Number(retry) * 1000 : Date.parse(retry) - received)
          : reset > 1e12 ? reset - received : reset > 1e9 ? reset * 1000 - received : reset * 1000;
        // Concurrent 429s may arrive out of order. Keep the longest outstanding cooldown.
        blockedUntil = Math.max(blockedUntil, received + (Number.isFinite(delay) && delay > 0 ? delay : MINUTE));
        const seconds = Math.ceil((blockedUntil - received) / 1000);
        throw new ValorantError(`VALORANT rate limit. Retry in ${seconds}s.`, { status: 429, rateLimited: true });
      }
      if (!response.ok) throw new ValorantError(response.status >= 500
        ? 'VALORANT service temporarily unavailable. Try again later.'
        : 'VALORANT request rejected. Check the input or ask an admin to check the API key.', { status: response.status });
      return await readBody(response, png, path.startsWith('v1/by-puuid/stored-matches/'));
    } catch (error) {
      controller.abort();
      if (error instanceof ValorantError) throw error;
      throw new ValorantError(error.name === 'AbortError' ? 'VALORANT request timed out.' : 'Could not load VALORANT data.');
    } finally {
      clearTimeout(timeout);
    }
  }

  async function request(path, minutes, { fresh = false, png = false } = {}) {
    if (!key) throw new ValorantError('Live VALORANT stats are unavailable. Ask an admin to configure HENRIK_API_KEY.');
    cache.sweep();
    const hit = cache.get(path);
    if (hit && !fresh) return hit.value;
    if (!pending.has(path)) {
      pending.set(path, fetchData(path, png).then(value => {
        cache.set(path, { value, expiresAt: Date.now() + minutes * MINUTE });
        return value;
      }).finally(() => pending.delete(path)));
    }
    return pending.get(path);
  }

  return {
    configured: Boolean(key),
    region,
    account: ({ name, tag }, fresh = false) =>
      request(`v2/account/${encode(name)}/${encode(tag)}`, 10, { fresh }),
    mmr: ({ name, tag, region: affinity = region, platform = 'pc' }, fresh = false) =>
      request(`v3/mmr/${encode(affinity)}/${encode(platform)}/${encode(name)}/${encode(tag)}`, 10, { fresh }),
    matches: ({ puuid, region: affinity = region }) =>
      request(`v1/by-puuid/stored-matches/${encode(affinity)}/${encode(puuid)}?size=5`, 3),
    preview: code => request(`v1/crosshair/generate?id=${encode(code)}`, 10, { png: true }),
  };
}

let shared;
export function getValorantApi() {
  return shared ??= createValorantApi(valorantEnv());
}
