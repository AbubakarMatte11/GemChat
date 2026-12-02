'use strict';

/**
 * In-memory sliding-window rate limiter keyed by an arbitrary string (here: user ids).
 * Single-process only; a multi-instance deployment would need a shared store (e.g. Redis).
 * @param {{ limit: number, windowMs: number, now?: () => number }} options
 */
function createRateLimiter({ limit, windowMs, now = Date.now }) {
  /** @type {Map<string, number[]>} */
  const hits = new Map();

  function prune(key, at) {
    const list = hits.get(key);
    if (!list) return [];
    while (list.length > 0 && list[0] <= at - windowMs) list.shift();
    if (list.length === 0) hits.delete(key);
    return list;
  }

  // Periodically drop idle keys so the map cannot grow without bound.
  const sweeper = setInterval(
    () => {
      const at = now();
      for (const key of [...hits.keys()]) prune(key, at);
    },
    Math.max(windowMs, 1000),
  );
  sweeper.unref();

  return {
    /**
     * Records a hit for `key` if it is within the limit.
     * @param {string} key
     * @returns {boolean} true when allowed, false when the limit is exceeded
     */
    take(key) {
      const at = now();
      const list = prune(key, at);
      if (list.length >= limit) return false;
      list.push(at);
      hits.set(key, list);
      return true;
    },
    reset() {
      hits.clear();
    },
    close() {
      clearInterval(sweeper);
      hits.clear();
    },
  };
}

module.exports = { createRateLimiter };
