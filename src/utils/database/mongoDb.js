import { MongoClient } from 'mongodb';
import { logger } from '../logger.js';

let client = null;
let collection = null;

const cache = new Map();
const DEFAULT_TTL_MS = 30_000;

function ttlFor(key) {
  const k = String(key);
  if (k.includes(':leveling:users:')) return 8_000;
  if (k === 'bot:presence') return 30_000;
  if (k.startsWith('poll')) return 20_000;
  return DEFAULT_TTL_MS;
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() > hit.expiresAt) return { value: hit.value, stale: true };
  return { value: hit.value, stale: false };
}

function cacheSet(key, value, ttl = null) {
  cache.set(key, {
    value,
    expiresAt: Date.now() + (ttl ?? ttlFor(key)),
  });
  if (cache.size > 4000) {
    const k = cache.keys().next().value;
    cache.delete(k);
  }
}

function cacheDel(key) {
  cache.delete(key);
}

class MongoKvStore {
  async connect() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI env var is missing');

    client = new MongoClient(uri, {
      maxPoolSize: 15,
      serverSelectionTimeoutMS: 15_000,
      retryWrites: true,
    });
    try {
      await client.connect();
      // Preserve database names embedded in existing connection strings.
      const hasDatabase = /^[^:]+:\/\/[^/]+\/[^/?]+/.test(uri.split('?')[0]);
      const db = client.db(hasDatabase ? undefined : process.env.MONGODB_DB || 'yuris_chamber');
      await db.command({ ping: 1 });
      collection = db.collection('kv');
      logger.info('MongoDB connected', { database: db.databaseName, collection: 'kv' });
      return true;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close() {
    const current = client;
    client = null;
    collection = null;
    cache.clear();
    await current?.close();
  }

  async get(key, defaultValue = null) {
    const k = String(key);
    const cached = cacheGet(k);
    if (cached && !cached.stale) {
      return cached.value !== undefined ? cached.value : defaultValue;
    }
    if (!collection) return defaultValue;

    try {
      const doc = await collection.findOne({ _id: k });
      if (!doc || !('value' in doc)) {
        cacheSet(k, defaultValue);
        return defaultValue;
      }
      cacheSet(k, doc.value);
      return doc.value;
    } catch (error) {
      logger.error(`Mongo get(${k}):`, error.message);
      if (cached) return cached.value !== undefined ? cached.value : defaultValue;
      return defaultValue;
    }
  }

  async set(key, value, _ttl = null) {
    const k = String(key);
    if (!collection) {
      throw new Error('MongoDB not connected — cannot save ' + k);
    }
    await collection.updateOne(
      { _id: k },
      { $set: { value, updatedAt: Date.now() } },
      { upsert: true },
    );
    cacheSet(k, value);
    return true;
  }

  async delete(key) {
    const k = String(key);
    cacheDel(k);
    if (!collection) return true;
    await collection.deleteOne({ _id: k });
    return true;
  }

  async list(prefix = '') {
    if (!collection) return [];
    const p = String(prefix || '');
    const filter = p
      ? { _id: { $regex: `^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } }
      : {};
    const docs = await collection.find(filter).project({ _id: 1 }).toArray();
    return docs.map((d) => d._id);
  }

  async exists(key) {
    const v = await this.get(key, undefined);
    return v !== undefined && v !== null;
  }

  async increment(key, amount = 1) {
    const current = Number(await this.get(key, 0)) || 0;
    const next = current + amount;
    await this.set(key, next);
    return next;
  }

  async decrement(key, amount = 1) {
    return this.increment(key, -amount);
  }
}

export const mongoDb = new MongoKvStore();
export default mongoDb;
