import { valorantEnv } from '../config/env.js';
import { ExpiringMap } from '../utils/expiringMap.js';

const MAX_BYTES = 256 * 1024;
const MINUTE = 60_000;
const encode = encodeURIComponent;

export class ValorantError extends Error {}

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
  if (png) return buffer;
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
    if (retryAt > now) throw new ValorantError(`VALORANT rate limit. Retry in ${Math.ceil((retryAt - now) / 1000)}s.`);
    starts.push(now);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const response = await fetchImpl(`https://api.henrikdev.xyz/valorant/${path}`, {
        headers: { Authorization: key }, signal: controller.signal, redirect: 'error',
      });
      if (response.status === 404) throw new ValorantError('No VALORANT data found. Check your Riot ID, region and platform.');
      if (response.status === 429) {
        const reset = Number(response.headers.get('X-Ratelimit-Reset')) || 60;
        const seconds = Math.max(1, Math.ceil(reset > 1e9 ? reset - Date.now() / 1000 : reset));
        blockedUntil = Date.now() + seconds * 1000;
        throw new ValorantError(`VALORANT rate limit. Retry in ${seconds}s.`);
      }
      if (!response.ok) throw new ValorantError(response.status >= 500
        ? 'VALORANT service temporarily unavailable. Try again later.'
        : 'VALORANT request rejected. Check the input or ask an admin to check the API key.');
      return await readBody(response, png, path.startsWith('v3/by-puuid/matches/'));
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
      request(`v3/by-puuid/matches/${encode(affinity)}/${encode(puuid)}?size=5`, 3),
    preview: code => request(`v1/crosshair/generate?id=${encode(code)}`, 10, { png: true }),
  };
}

let shared;
export function getValorantApi() {
  return shared ??= createValorantApi(valorantEnv());
}
