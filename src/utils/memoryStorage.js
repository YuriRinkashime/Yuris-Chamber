// memoryStorage.js

class MemoryStorage {
    constructor() {
        this.data = new Map();
        this.expirationTimes = new Map();
    }

    async get(key, defaultValue = null) {
        return structuredClone(this.read(key) ?? defaultValue);
    }

    read(key) {
        const value = this.data.get(key);

        if (this.expirationTimes.has(key)) {
            const expirationTime = this.expirationTimes.get(key);
            if (Date.now() > expirationTime) {
                this.data.delete(key);
                this.expirationTimes.delete(key);
                return undefined;
            }
        }

        return value;
    }

    async set(key, value, ttl = null) {
        this.data.set(key, structuredClone(value));
        this.expirationTimes.delete(key);

        if (ttl && ttl > 0) {
            this.expirationTimes.set(key, Date.now() + (ttl * 1000));
        }

        return true;
    }

    async updateAtomic(key, transform) {
        const next = transform(structuredClone(this.read(key) ?? null));
        if (next === undefined) return null;
        this.data.set(key, structuredClone(next));
        return next;
    }

    async delete(key) {
        this.data.delete(key);
        this.expirationTimes.delete(key);
        return true;
    }

    async list(prefix) {
        const keys = [];
        for (const key of this.data.keys()) {
            if (key.startsWith(prefix)) {
                if (this.expirationTimes.has(key)) {
                    const expirationTime = this.expirationTimes.get(key);
                    if (Date.now() > expirationTime) {
                        this.data.delete(key);
                        this.expirationTimes.delete(key);
                        continue;
                    }
                }
                keys.push(key);
            }
        }
        return keys;
    }

    async exists(key) {
        return this.read(key) != null;
    }

    async increment(key, amount = 1) {
        // No await between the read and write.
        const next = (this.read(key) ?? 0) + amount;
        if (!Number.isFinite(next)) throw new Error('Invalid counter');
        this.data.set(key, next);
        return next;
    }

    async decrement(key, amount = 1) {
        return this.increment(key, -amount);
    }

    async clear() {
        this.data.clear();
        this.expirationTimes.clear();
        return true;
    }
}

export { MemoryStorage };