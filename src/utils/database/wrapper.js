import { setTimeout as delay } from 'node:timers/promises';
import { envFlag } from '../../config/env.js';
import { MemoryStorage } from '../memoryStorage.js';
import { mongoDb } from './mongoDb.js';
import { logger } from '../logger.js';
import { validateGuildConfigOrThrow } from '../schemas.js';

/**
 * MongoDB-only wrapper.
 * NEVER uses memory fallback when MONGODB_URI is set (that was wiping levels on restart).
 */
class DatabaseWrapper {
  constructor() {
    this.initialized = false;
    this.db = null;
    this.useFallback = false;
    this.connectionType = 'none';
    this.degradedReason = null;
  }

  async initialize() {
    if (this.initialized) return;

    const uri = process.env.MONGODB_URI;
    if (!uri) {
      const allowMem = envFlag(process.env.ALLOW_MEMORY_DB) && process.env.NODE_ENV !== 'production';
      if (!allowMem) {
        throw new Error(
          'MONGODB_URI is missing. Refusing memory DB (would reset levels on restart).',
        );
      }
      logger.warn('MONGODB_URI missing — memory DB (ALLOW_MEMORY_DB=1)');
      this.db = new MemoryStorage();
      this.useFallback = true;
      this.connectionType = 'memory';
      this.degradedReason = 'NO_MONGODB_URI';
      this.initialized = true;
      return;
    }

    const controller = new AbortController();
    this.startup = controller;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        logger.info(`Connecting to MongoDB (attempt ${attempt}/3)...`);
        this.connecting = mongoDb.connect();
        const ok = await this.connecting;
        if (controller.signal.aborted) return;
        if (ok) {
          this.db = mongoDb;
          this.connectionType = 'mongodb';
          this.useFallback = false;
          this.degradedReason = null;
          this.initialized = true;
          logger.info('✅ MongoDB initialized (levels persist here)');
          return;
        }
        lastErr = new Error('mongoDb.connect returned false');
      } catch (error) {
        if (controller.signal.aborted) return;
        lastErr = error;
        logger.warn(`Mongo attempt ${attempt} failed:`, error.message);
      }
      if (attempt < 3) await delay(1500 * attempt, null, { signal: controller.signal }).catch(() => {});
      if (controller.signal.aborted) return;
    }

    // Do NOT fall back to memory — that resets levels every restart
    throw new Error(
      `MongoDB unavailable after 3 attempts: ${lastErr?.message || lastErr}. Levels not loaded.`,
    );
  }

  async close() {
    this.startup?.abort();
    await this.connecting?.catch(() => {});
    const store = this.db ?? mongoDb;
    this.db = null;
    this.initialized = false;
    this.connectionType = 'none';
    this.useFallback = false;
    this.degradedReason = null;
    await store.close?.();
  }

  requireStore() {
    if (!this.isAvailable()) throw new Error('Database unavailable');
    return this.db;
  }

  async set(key, value, ttl = null) {
    if (typeof key === 'string' && /^guild:[^:]+:config$/.test(key)) {
      const guildId = key.split(':')[1];
      validateGuildConfigOrThrow(value, {
        guildId,
        errorCode: 'VALIDATION_FAILED',
      });
    }
    return this.requireStore().set(key, value, ttl);
  }

  async get(key, defaultValue = null) {
    return this.requireStore().get(key, defaultValue);
  }

  async updateAtomic(key, transform) {
    return this.requireStore().updateAtomic(key, transform);
  }

  async delete(key) {
    return this.requireStore().delete(key);
  }

  async list(prefix) {
    return this.requireStore().list(prefix);
  }

  async exists(key) {
    const store = this.requireStore();
    if (store.exists) return store.exists(key);
    const value = await store.get(key);
    return value !== null && value !== undefined;
  }

  async increment(key, amount = 1) {
    return this.requireStore().increment(key, amount);
  }

  async decrement(key, amount = 1) {
    return this.increment(key, -amount);
  }

  isAvailable() {
    return this.initialized && Boolean(this.db);
  }

  isDegraded() {
    return this.useFallback;
  }

  getStatus() {
    return {
      initialized: this.initialized,
      connectionType: this.connectionType,
      isDegraded: this.useFallback,
      isAvailable: this.isAvailable(),
      degradedReason: this.degradedReason,
    };
  }

  getConnectionType() {
    return this.connectionType;
  }
}

export const db = new DatabaseWrapper();

export async function initializeDatabase() {
  try {
    logger.info('Initializing Database (MongoDB)...');
    await db.initialize();
    logger.info(`✅ Database initialized (${db.getConnectionType()})`);
    return { db };
  } catch (error) {
    logger.error('❌ Database Initialization Error:', error);
    throw error; // surface to app start — better crash than silent memory wipe
  }
}

export async function getFromDb(key, defaultValue = null) {
  return db.get(key, defaultValue);
}

export async function setInDb(key, value, ttl = null) {
  return db.set(key, value, ttl);
}

export async function deleteFromDb(key) {
  return db.delete(key);
}
