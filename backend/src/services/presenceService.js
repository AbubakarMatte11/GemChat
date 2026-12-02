'use strict';

const { BUDDY_ID } = require('../lib/ids');

/**
 * Tracks online users by counting their connected sockets (one user can have many tabs).
 *
 * Going offline is debounced by `graceMs`: when the last socket disconnects the user stays
 * online for the grace period, and a reconnect within it (page reload, network blip) cancels the
 * offline transition entirely. So online/offline broadcasts for a user are at least `graceMs`
 * apart and reloads do not flicker.
 *
 * Single-process state; a multi-instance deployment needs a shared adapter/store.
 *
 * @param {{ graceMs?: number, clock: { current(): number } }} options
 */
function createPresenceService({ graceMs = 1500, clock }) {
  /** @type {Map<string, number>} */
  const sockets = new Map();
  /** @type {Map<string, number>} last offline time seen by this process */
  const lastSeenAt = new Map();
  /** @type {Map<string, { timer: NodeJS.Timeout, fire: () => void }>} */
  const pendingOffline = new Map();

  return {
    /**
     * @param {string} uid
     * @returns {boolean} true when the user just came online (broadcast it)
     */
    connect(uid) {
      sockets.set(uid, (sockets.get(uid) ?? 0) + 1);
      const pending = pendingOffline.get(uid);
      if (pending) {
        clearTimeout(pending.timer);
        pendingOffline.delete(uid);
        return false; // never went offline
      }
      return sockets.get(uid) === 1;
    },
    /**
     * @param {string} uid
     * @param {(at: number) => void} onOffline called once the grace period passes without a
     *   reconnect, with the user's lastSeen time
     */
    disconnect(uid, onOffline) {
      const count = (sockets.get(uid) ?? 0) - 1;
      if (count > 0) {
        sockets.set(uid, count);
        return;
      }
      if (!sockets.has(uid)) return;
      sockets.delete(uid);
      const at = clock.current();
      const fire = () => {
        pendingOffline.delete(uid);
        lastSeenAt.set(uid, at);
        onOffline(at);
      };
      const timer = setTimeout(fire, graceMs);
      timer.unref();
      pendingOffline.set(uid, { timer, fire });
    },
    /** @param {string} uid */
    isOnline(uid) {
      return uid === BUDDY_ID || sockets.has(uid) || pendingOffline.has(uid);
    },
    /** @param {string} uid @returns {number | null} */
    lastSeen(uid) {
      return lastSeenAt.get(uid) ?? null;
    },
    /** @param {string} uid */
    socketCount(uid) {
      return sockets.get(uid) ?? 0;
    },
    /** Completes pending offline transitions now (graceful shutdown: lastSeen gets written). */
    flush() {
      for (const { timer, fire } of [...pendingOffline.values()]) {
        clearTimeout(timer);
        fire();
      }
    },
    reset() {
      for (const { timer } of pendingOffline.values()) clearTimeout(timer);
      pendingOffline.clear();
      sockets.clear();
      lastSeenAt.clear();
    },
  };
}

module.exports = { createPresenceService };
