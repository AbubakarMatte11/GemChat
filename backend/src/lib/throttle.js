'use strict';

/**
 * Per-key leading + trailing throttle: the first call runs immediately; calls within `windowMs`
 * of the last run are coalesced into a single run at the end of the window. Used to avoid
 * repeating per-connection work (profile upsert, pending deliveries) on reconnect storms while
 * still never dropping the work entirely.
 *
 * @param {{ windowMs: number, now?: () => number }} options
 */
function createKeyedThrottle({ windowMs, now = Date.now }) {
  /** @type {Map<string, number>} */
  const lastRun = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  const trailing = new Map();

  return {
    /**
     * @param {string} key
     * @param {() => void} fn
     * @returns {'ran' | 'scheduled' | 'coalesced'}
     */
    run(key, fn) {
      const at = now();
      const last = lastRun.get(key);
      if (windowMs <= 0 || last === undefined || at - last >= windowMs) {
        lastRun.set(key, at);
        if (lastRun.size > 50_000) lastRun.delete(lastRun.keys().next().value);
        fn();
        return 'ran';
      }
      if (trailing.has(key)) return 'coalesced';
      const timer = setTimeout(
        () => {
          trailing.delete(key);
          lastRun.set(key, now());
          fn();
        },
        last + windowMs - at,
      );
      timer.unref();
      trailing.set(key, timer);
      return 'scheduled';
    },
    reset() {
      for (const timer of trailing.values()) clearTimeout(timer);
      trailing.clear();
      lastRun.clear();
    },
  };
}

module.exports = { createKeyedThrottle };
