import { MongoClient } from 'mongodb';
import { setTimeout as delay } from 'node:timers/promises';
import { logger } from '../logger.js';
import { Mutex } from '../mutex.js';

let client = null;
let collection = null;
const pending = new Set();

async function track(operation) {
  pending.add(operation);
  try {
    return await operation;
  } finally {
    pending.delete(operation);
  }
}

async function readWithRetry(store, read) {
  try {
    return await read();
  } catch (error) {
    if (!['MongoNetworkTimeoutError', 'MongoServerSelectionError'].includes(error?.name)
        || store !== collection || mongoDb.closed) throw error;
    await delay(250);
    if (store !== collection || mongoDb.closed) throw error;
    return read();
  }
}

const cache = new Map();
const DEFAULT_TTL_MS = 30_000;

function ttlFor(key) {
  const k = String(key);
  if (k.includes(':leveling:users:')) return 8_000;
  if (k === 'bot:presence') return 30_000;
  if (k.startsWith('poll')) return 20_000;
  return DEFAULT_TTL_MS;
}

function reportFailure(operation, error, level = 'error') {
  if (mongoDb.closed && error?.name === 'MongoClientClosedError') return;
  const name = error?.name ?? 'UnknownError';
  const code = error?.code;
  logger[level]('MongoDB ' + operation + ' failed (' + name + ', ' + (code ?? 'unknown') + ')',
    { operation, name, code });
}

function requireCollection() {
  if (!collection) throw new Error('MongoDB is not connected');
  return collection;
}

// Serialize local cache publication with reads and invalidate ambiguous writes.
function withKey(key, operation, task) {
  const k = String(key);
  if (mongoDb.closed) throw new Error('Database is closing');
  return track(Mutex.runExclusive('mongo:' + k, async () => {
    try {
      return await task(k, requireCollection());
    } catch (error) {
      cache.delete(k);
      reportFailure(operation, error);
      throw error;
    }
  }));
}

function publish(key, value, store) {
  if (store !== collection) return;
  cache.set(key, { value: structuredClone(value), expiresAt: Date.now() + ttlFor(key) });
  if (cache.size > 1000) cache.delete(cache.keys().next().value);
}

class MongoKvStore {
  async connect() {
    this.closed = false;
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI env var is missing');

    client = new MongoClient(uri, {
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 8_000,
      socketTimeoutMS: 20_000,
      maxIdleTimeMS: 60_000,
      // Keep the driver from adding extra attempts beneath readWithRetry.
      retryReads: false,
      retryWrites: true,
    });
    client.on('topologyDescriptionChanged', ({ previousDescription, newDescription }) => {
      if (previousDescription.type !== newDescription.type) {
        logger.info('MongoDB topology changed from ' + previousDescription.type + ' to ' + newDescription.type,
          { from: previousDescription.type, to: newDescription.type });
      }
    });
    client.on('serverHeartbeatFailed', ({ failure }) => {
      reportFailure('heartbeat', failure, 'warn');
    });
    client.on('error', error => reportFailure('client', error));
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
      reportFailure('connect', error);
      await this.close();
      this.closed = false;
      throw error;
    }
  }

  async close() {
    this.closed = true;
    const current = client;
    // Let queued per-key work finish before the driver tears down its sockets.
    await Promise.allSettled([...pending]);
    client = null;
    collection = null;
    cache.clear();
    await current?.close();
  }

  async get(key, defaultValue = null) {
    // Direct probes after an intentional close have no data. The wrapper
    // rejects application reads unless a store has been initialized.
    if (this.closed) return null;
    return withKey(key, 'get', async (k, store) => {
      const hit = cache.get(k);
      if (hit && hit.expiresAt > Date.now()) return structuredClone(hit.value);
      cache.delete(k);
      const doc = await readWithRetry(store, () => store.findOne({ _id: k }));
      if (!doc) return structuredClone(defaultValue);
      if (doc.value === undefined) throw new Error('Malformed database record');
      publish(k, doc.value, store);
      return structuredClone(doc.value);
    });
  }

  async set(key, value) {
    const snapshot = structuredClone(value);
    return withKey(key, 'set', async (k, store) => {
      const result = await store.updateOne(
        { _id: k }, { $set: { value: snapshot, updatedAt: Date.now() }, $inc: { revision: 1 } }, { upsert: true },
      );
      if (!result.acknowledged) throw new Error('Unacknowledged write');
      publish(k, snapshot, store);
      return true;
    });
  }

  // Read the current revision directly. A transform may run again after a
  // competing write, so it must be synchronous and free of external effects.
  async updateAtomic(key, transform) {
    return withKey(key, 'update', async (k, store) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const doc = await store.findOne({ _id: k });
        if (doc && doc.value === undefined) throw new Error('Malformed database record');
        const value = transform(doc?.value ?? null);
        if (value === undefined) {
          cache.delete(k);
          return null;
        }
        const snapshot = structuredClone(value);
        try {
          const result = await store.updateOne(
            { _id: k, revision: doc?.revision ?? { $exists: false } },
            { $set: { value: snapshot, updatedAt: Date.now() }, $inc: { revision: 1 } },
            { upsert: !doc },
          );
          if (!result.acknowledged) throw new Error('Unacknowledged update');
          if (!result.matchedCount && !result.upsertedCount) continue;
          publish(k, snapshot, store);
          return snapshot;
        } catch (error) {
          if (doc || error.code !== 11000) throw error;
        }
      }
      throw new Error('Too many concurrent updates');
    });
  }

  async delete(key) {
    return withKey(key, 'delete', async (k, store) => {
      const result = await store.deleteOne({ _id: k });
      if (result.acknowledged === false) throw new Error('Unacknowledged delete');
      cache.delete(k);
      return true;
    });
  }

  async list(prefix = '') {
    const p = String(prefix || '');
    const filter = p
      ? { _id: { $regex: `^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } }
      : {};
    try {
      if (this.closed) throw new Error('Database is closing');
      const store = requireCollection();
      const docs = await track(readWithRetry(store, () => store.find(filter).project({ _id: 1 }).toArray()));
      return docs.map(d => d._id);
    } catch (error) {
      reportFailure('list', error);
      throw error;
    }
  }

  async exists(key) {
    const v = await this.get(key);
    return v !== undefined && v !== null;
  }

  async increment(key, amount = 1) {
    return withKey(key, 'increment', async (k, store) => {
      const doc = await store.findOneAndUpdate(
        { _id: k }, { $inc: { value: amount, revision: 1 }, $set: { updatedAt: Date.now() } },
        { upsert: true, returnDocument: 'after' },
      );
      if (!Number.isFinite(doc?.value)) throw new Error('Invalid counter result');
      publish(k, doc.value, store);
      return doc.value;
    });
  }

  async decrement(key, amount = 1) {
    return this.increment(key, -amount);
  }
}

export const mongoDb = new MongoKvStore();
export default mongoDb;
