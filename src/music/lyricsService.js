export const LYRICS_TIMEOUT_MS = 6_000;
export const LYRICS_MAX_BYTES = 64 * 1024;
export const LRCLIB_BASE_URL = 'https://lrclib.net/api';

const JUNK_PATTERNS = [
  /\s*[\(\[]\s*(?:official\s+)?(?:music\s+)?(?:video|audio|lyric(?:s)?(?:\s+video)?|visualizer|mv|m\/v|hd|hq|4k|8k|remaster(?:ed)?(?:\s+\d{4})?|explicit|clean|radio\s+edit|album\s+version|live(?:\s+[^\)\]]*)?|acoustic|extended(?:\s+mix)?|sped\s+up|slowed(?:\s*\+?\s*reverb)?|bass\s+boosted|color\s+coded(?:\s+lyrics)?)\s*[\)\]]/gi,
  /\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\s+[^\)\]]+[\)\]]/gi,
  /\s+(?:feat\.?|ft\.?|featuring)\s+[^-|]+$/gi,
  /\s*\|\s*[^|]+$/g,
  /\s*\/\/\s*[^/]+$/g,
];

export function cleanTrackTitle(rawTitle = '') {
  let cleaned = String(rawTitle || '').trim();
  for (const pattern of JUNK_PATTERNS) {
    cleaned = cleaned.replace(pattern, '');
  }
  return cleaned
    .replace(/\s{2,}/g, ' ')
    .replace(/^[-–—:\s]+|[-–—:\s]+$/g, '')
    .trim();
}

export function cleanTrackAuthor(rawAuthor = '') {
  return String(rawAuthor || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .replace(/\s*Official$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Split artist and title when a YouTube title already includes "Artist - Title".
 */
export function parseArtistAndTitle(rawTitle = '', rawAuthor = '') {
  const title = cleanTrackTitle(rawTitle);
  const author = cleanTrackAuthor(rawAuthor);

  const dashMatch = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    const [, parsedArtist, parsedTitle] = dashMatch;
    return {
      artist: cleanTrackAuthor(parsedArtist),
      title: cleanTrackTitle(parsedTitle),
    };
  }

  return { artist: author, title };
}

export function paginateLyrics(text, maxChars = 3800) {
  const normalized = String(text || '').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const lines = normalized.split('\n');
  const pages = [];
  let current = '';

  for (const line of lines) {
    const safeLine = line.length > maxChars ? `${line.slice(0, maxChars - 3)}...` : line;
    const candidate = current ? `${current}\n${safeLine}` : safeLine;
    if (candidate.length > maxChars) {
      if (current) pages.push(current);
      current = safeLine;
    } else {
      current = candidate;
    }
  }

  if (current) pages.push(current);
  return pages;
}

async function readResponseWithByteLimit(response, maxBytes) {
  const declaredLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    const err = new Error(`Lyrics response exceeded ${maxBytes} byte limit`);
    err.code = 'LYRICS_RESPONSE_TOO_LARGE';
    throw err;
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += bytes.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          const err = new Error(`Lyrics response exceeded ${maxBytes} byte limit`);
          err.code = 'LYRICS_RESPONSE_TOO_LARGE';
          throw err;
        }
        chunks.push(bytes);
      }
    } finally {
      reader.releaseLock?.();
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8').decode(merged);
  }

  const text = await response.text();
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > maxBytes) {
    const err = new Error(`Lyrics response exceeded ${maxBytes} byte limit`);
    err.code = 'LYRICS_RESPONSE_TOO_LARGE';
    throw err;
  }
  return text;
}

async function fetchJsonBounded(url, { fetchImpl = globalThis.fetch, timeoutMs = LYRICS_TIMEOUT_MS, maxBytes = LYRICS_MAX_BYTES } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Lyrics request timed out')), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Yuris-Chamber/4.0 (Discord Bot)',
      },
      signal: controller.signal,
    });

    if (response.status === 404) {
      return { status: 404, data: null };
    }

    if (!response.ok) {
      const err = new Error(`Lyrics provider returned HTTP ${response.status}`);
      err.code = 'LYRICS_HTTP_ERROR';
      err.status = response.status;
      throw err;
    }

    const bodyText = await readResponseWithByteLimit(response, maxBytes);
    const data = JSON.parse(bodyText);
    return { status: response.status, data };
  } catch (error) {
    if (error?.name === 'AbortError' || controller.signal.aborted) {
      const err = new Error('Lyrics request timed out');
      err.code = 'LYRICS_TIMEOUT';
      throw err;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function stripSyncedTimestamps(synced = '') {
  return String(synced || '')
    .replace(/^\[\d{2}:\d{2}(?:\.\d{1,3})?\]\s*/gm, '')
    .trim();
}

function extractLyricsEntry(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.instrumental && !item.plainLyrics && !item.syncedLyrics) {
    return {
      found: false,
      instrumental: true,
      title: item.trackName || '',
      artist: item.artistName || '',
      reason: 'This track is marked as instrumental.',
    };
  }
  const text = (item.plainLyrics || stripSyncedTimestamps(item.syncedLyrics) || '').trim();
  if (!text) return null;

  return {
    found: true,
    title: item.trackName || '',
    artist: item.artistName || '',
    album: item.albumName || '',
    plainLyrics: text,
    syncedLyrics: item.syncedLyrics || null,
    pages: paginateLyrics(text),
  };
}

export async function fetchLyrics({
  title = '',
  author = '',
  query = '',
  durationSec = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = LYRICS_TIMEOUT_MS,
  maxBytes = LYRICS_MAX_BYTES,
} = {}) {
  const opts = { fetchImpl, timeoutMs, maxBytes };

  const parsed = query
    ? parseArtistAndTitle(query, '')
    : parseArtistAndTitle(title, author);

  const searchTitle = parsed.title;
  const searchArtist = parsed.artist;

  if (!searchTitle && !query) {
    return { found: false, reason: 'No track title or search query provided.' };
  }

  // 1. Try exact /api/get when we have both artist and track name.
  if (searchTitle && searchArtist) {
    const params = new URLSearchParams({
      track_name: searchTitle,
      artist_name: searchArtist,
    });
    if (Number.isFinite(durationSec) && durationSec > 0) {
      params.set('duration', String(Math.round(durationSec)));
    }
    const exact = await fetchJsonBounded(`${LRCLIB_BASE_URL}/get?${params.toString()}`, opts);
    if (exact.data) {
      const entry = extractLyricsEntry(exact.data);
      if (entry) return entry;
    }
  }

  // 2. Fall back to /api/search with cleaned query.
  const searchQuery = [searchArtist, searchTitle].filter(Boolean).join(' ') || cleanTrackTitle(query);
  const searchParams = new URLSearchParams({ q: searchQuery });
  const searchResult = await fetchJsonBounded(`${LRCLIB_BASE_URL}/search?${searchParams.toString()}`, opts);

  if (Array.isArray(searchResult.data) && searchResult.data.length > 0) {
    for (const candidate of searchResult.data) {
      const entry = extractLyricsEntry(candidate);
      if (entry?.found) return entry;
    }
    const first = extractLyricsEntry(searchResult.data[0]);
    if (first) return first;
  }

  return {
    found: false,
    reason: `No lyrics found for "${searchQuery}".`,
  };
}
