// One sweep for the whole map, independent of replacements and back navigation.
export class ExpiringMap extends Map {
  constructor(limit = 4096) {
    super();
    this.limit = limit;
  }

  set(key, value) {
    this.delete(key);
    if (this.size >= this.limit) this.delete(this.keys().next().value);
    return super.set(key, value);
  }

  get(key) {
    const value = super.get(key);
    if (value == null) return undefined;
    if ((value.expiresAt ?? value) > Date.now()) return value;
    this.delete(key);
    return undefined;
  }

  has(key) {
    return this.get(key) !== undefined;
  }

  sweep(now = Date.now()) {
    for (const [key, value] of this) {
      if ((value.expiresAt ?? value) <= now) this.delete(key);
    }
  }
}
