'use strict';

/**
 * Bounded TTL set: remembers keys for `ttlMs`, evicting the oldest entries beyond `maxSize`.
 * @param {{ ttlMs: number, maxSize: number, now?: () => number }} options
 */
function createTtlSet({ ttlMs, maxSize, now = Date.now }) {
  /** @type {Map<string, number>} key -> expiry (insertion order = age) */
  const entries = new Map();
  return {
    /** @param {string} key */
    has(key) {
      const expiry = entries.get(key);
      if (expiry === undefined) return false;
      if (expiry <= now()) {
        entries.delete(key);
        return false;
      }
      return true;
    },
    /** @param {string} key */
    add(key) {
      if (ttlMs <= 0) return;
      entries.delete(key);
      entries.set(key, now() + ttlMs);
      while (entries.size > maxSize) entries.delete(entries.keys().next().value);
    },
    /** @param {string} key */
    delete(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createTtlSet };
