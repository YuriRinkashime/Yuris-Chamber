import { z } from 'zod';

export const DEFAULT_VOLUME = 60;
export const MIN_VOLUME = 1;
export const MAX_VOLUME = 100;
export const MAX_PLAYLISTS_PER_USER = 10;
export const MAX_TRACKS_PER_PLAYLIST = 100;

const snowflakeOrNull = z.string().regex(/^[0-9]{17,20}$/).nullable().default(null);

export const GuildMusicConfigSchema = z.object({
  djRoleId: snowflakeOrNull,
  stay247: z.object({
    enabled: z.boolean().default(false),
    voiceChannelId: snowflakeOrNull,
    textChannelId: snowflakeOrNull,
  }).default({
    enabled: false,
    voiceChannelId: null,
    textChannelId: null,
  }),
  defaultVolume: z.number().int().min(MIN_VOLUME).max(MAX_VOLUME).default(DEFAULT_VOLUME),
  autoplay: z.boolean().default(false),
  vcStatusEnabled: z.boolean().default(true),
});

export const StoredTrackSchema = z.object({
  title: z.string().min(1).max(200),
  author: z.string().max(150).default('Unknown'),
  uri: z.string().max(500).default(''),
  identifier: z.string().max(200).default(''),
  durationMs: z.number().int().min(0).default(0),
});

export const UserPlaylistSchema = z.object({
  name: z.string().min(1).max(50),
  tracks: z.array(StoredTrackSchema).max(MAX_TRACKS_PER_PLAYLIST),
  updatedAt: z.number().int().nonnegative(),
});

export function getGuildMusicConfigKey(guildId) {
  return `guild:${guildId}:music:config`;
}

export function getUserPlaylistsKey(userId) {
  return `user:${userId}:music:playlists`;
}

export function clampVolume(value) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return DEFAULT_VOLUME;
  return Math.min(MAX_VOLUME, Math.max(MIN_VOLUME, num));
}

export function createDefaultGuildMusicConfig() {
  return GuildMusicConfigSchema.parse({});
}

function normalizeGuildMusicConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return createDefaultGuildMusicConfig();
  }
  const merged = {
    djRoleId: raw.djRoleId ?? null,
    stay247: {
      enabled: Boolean(raw.stay247?.enabled),
      voiceChannelId: raw.stay247?.voiceChannelId ?? null,
      textChannelId: raw.stay247?.textChannelId ?? null,
    },
    defaultVolume: raw.defaultVolume != null ? clampVolume(raw.defaultVolume) : DEFAULT_VOLUME,
    autoplay: Boolean(raw.autoplay),
    vcStatusEnabled: raw.vcStatusEnabled !== undefined ? Boolean(raw.vcStatusEnabled) : true,
  };
  return GuildMusicConfigSchema.parse(merged);
}

function requireDb(db) {
  if (!db || typeof db.get !== 'function' || typeof db.set !== 'function') {
    throw new Error('Storage backend is unavailable for music state.');
  }
  return db;
}

/**
 * Load per-guild music config.
 * Storage misses return defaults; storage errors propagate without caching fallbacks.
 */
export async function getGuildMusicConfig(db, guildId) {
  const store = requireDb(db);
  const raw = await store.get(getGuildMusicConfigKey(guildId), null);
  if (raw === null || raw === undefined) {
    return createDefaultGuildMusicConfig();
  }
  return normalizeGuildMusicConfig(raw);
}

export async function updateGuildMusicConfig(db, guildId, patch = {}) {
  const store = requireDb(db);
  const key = getGuildMusicConfigKey(guildId);

  const applyPatch = (current) => {
    const base = normalizeGuildMusicConfig(current);
    const next = {
      ...base,
      ...(patch.djRoleId !== undefined ? { djRoleId: patch.djRoleId || null } : {}),
      ...(patch.defaultVolume !== undefined ? { defaultVolume: clampVolume(patch.defaultVolume) } : {}),
      ...(patch.autoplay !== undefined ? { autoplay: Boolean(patch.autoplay) } : {}),
      ...(patch.vcStatusEnabled !== undefined ? { vcStatusEnabled: Boolean(patch.vcStatusEnabled) } : {}),
      ...(patch.stay247 !== undefined
        ? {
            stay247: {
              ...base.stay247,
              ...patch.stay247,
            },
          }
        : {}),
    };
    return normalizeGuildMusicConfig(next);
  };

  if (typeof store.updateAtomic === 'function') {
    return store.updateAtomic(key, applyPatch);
  }

  const current = await store.get(key, null);
  const next = applyPatch(current);
  await store.set(key, next);
  return next;
}

export async function disableStay247(db, guildId) {
  return updateGuildMusicConfig(db, guildId, {
    stay247: {
      enabled: false,
      voiceChannelId: null,
      textChannelId: null,
    },
  });
}

export async function getAllStay247Guilds(db) {
  const store = requireDb(db);
  if (typeof store.list !== 'function') return [];

  const keys = await store.list('guild:');
  const configKeys = (Array.isArray(keys) ? keys : []).filter((k) =>
    typeof k === 'string' && /^guild:[^:]+:music:config$/.test(k),
  );

  const results = [];
  for (const key of configKeys) {
    const guildId = key.split(':')[1];
    const raw = await store.get(key, null);
    if (!raw) continue;
    const config = normalizeGuildMusicConfig(raw);
    if (config.stay247.enabled && config.stay247.voiceChannelId) {
      results.push({ guildId, stay247: config.stay247, config });
    }
  }
  return results;
}

export function normalizePlaylistKey(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function sanitizeTrackMetadata(track) {
  const info = track?.info ?? track ?? {};
  const title = String(info.title || 'Unknown Title').trim().slice(0, 200) || 'Unknown Title';
  const author = String(info.author || 'Unknown').trim().slice(0, 150) || 'Unknown';
  const uri = String(info.uri || '').trim().slice(0, 500);
  const identifier = String(info.identifier || '').trim().slice(0, 200);
  const rawDuration = Number(info.durationMs ?? info.duration ?? info.length ?? 0);
  const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.floor(rawDuration) : 0;

  return StoredTrackSchema.parse({
    title,
    author,
    uri,
    identifier,
    durationMs,
  });
}

export async function getUserPlaylists(db, userId) {
  const store = requireDb(db);
  const raw = await store.get(getUserPlaylistsKey(userId), null);
  if (!raw || typeof raw !== 'object') return {};
  return raw;
}

export async function getUserPlaylist(db, userId, name) {
  const playlists = await getUserPlaylists(db, userId);
  const key = normalizePlaylistKey(name);
  return playlists[key] ?? null;
}

export async function saveUserPlaylist(db, userId, name, tracks) {
  const store = requireDb(db);
  const displayName = String(name || '').trim().slice(0, 50);
  const playlistKey = normalizePlaylistKey(displayName);
  if (!playlistKey) {
    const err = new Error('Playlist name cannot be empty.');
    err.code = 'INVALID_PLAYLIST_NAME';
    throw err;
  }

  if (!Array.isArray(tracks) || tracks.length === 0) {
    const err = new Error('Cannot save an empty playlist.');
    err.code = 'EMPTY_PLAYLIST';
    throw err;
  }

  const sanitizedTracks = tracks.slice(0, MAX_TRACKS_PER_PLAYLIST).map(sanitizeTrackMetadata);
  const truncatedCount = Math.max(0, tracks.length - MAX_TRACKS_PER_PLAYLIST);
  const entry = UserPlaylistSchema.parse({
    name: displayName,
    tracks: sanitizedTracks,
    updatedAt: Date.now(),
  });

  const dbKey = getUserPlaylistsKey(userId);
  const applySave = (current) => {
    const map = current && typeof current === 'object' ? { ...current } : {};
    const isUpdate = Object.prototype.hasOwnProperty.call(map, playlistKey);
    if (!isUpdate && Object.keys(map).length >= MAX_PLAYLISTS_PER_USER) {
      const err = new Error(`You can save at most ${MAX_PLAYLISTS_PER_USER} personal playlists.`);
      err.code = 'PLAYLIST_LIMIT_REACHED';
      throw err;
    }
    map[playlistKey] = entry;
    return map;
  };

  if (typeof store.updateAtomic === 'function') {
    await store.updateAtomic(dbKey, applySave);
  } else {
    const current = await store.get(dbKey, null);
    const next = applySave(current);
    await store.set(dbKey, next);
  }

  return {
    playlist: entry,
    truncatedCount,
    maxTracks: MAX_TRACKS_PER_PLAYLIST,
  };
}

export async function deleteUserPlaylist(db, userId, name) {
  const store = requireDb(db);
  const playlistKey = normalizePlaylistKey(name);
  if (!playlistKey) return false;

  const dbKey = getUserPlaylistsKey(userId);
  let deleted = false;

  const applyDelete = (current) => {
    if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, playlistKey)) {
      deleted = false;
      return undefined;
    }
    const next = { ...current };
    delete next[playlistKey];
    deleted = true;
    return next;
  };

  if (typeof store.updateAtomic === 'function') {
    await store.updateAtomic(dbKey, applyDelete);
  } else {
    const current = await store.get(dbKey, null);
    const next = applyDelete(current);
    if (next !== undefined) {
      await store.set(dbKey, next);
    }
  }

  return deleted;
}
