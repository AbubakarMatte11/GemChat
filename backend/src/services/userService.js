'use strict';

const { BUDDY_ID } = require('../lib/ids');
const { toPublicUser } = require('../lib/validation');
const { createTtlSet } = require('../lib/ttl-cache');

const LIST_USERS_PAGE_SIZE = 1000; // firebase-admin maximum
const MAX_DIRECTORY_PAGES = 50; // hard stop: 50k users

/**
 * User directory (Firebase Auth) and profiles (users/{uid}).
 *
 * @param {{
 *   db: any,
 *   auth: {
 *     listUsers(max: number, pageToken?: string): Promise<{ users: any[], pageToken?: string }>,
 *     getUser(uid: string): Promise<any | null>,
 *   },
 *   logger: import('pino').Logger,
 *   cacheTtlMs: number,
 *   negativeCacheTtlMs?: number,
 *   now?: () => number,
 * }} deps
 *   cacheTtlMs: directory cache lifetime (0 disables caching, as in the mock server);
 *   negativeCacheTtlMs: how long "user does not exist" answers are remembered.
 */
function createUserService({
  db,
  auth,
  logger,
  cacheTtlMs,
  negativeCacheTtlMs = cacheTtlMs > 0 ? 60_000 : 0,
  now = Date.now,
}) {
  /** @type {{ at: number, users: Map<string, { uid: string, name: string, email: string | null, picture: string | null, lastSeen: number | null }> } | null} */
  let cache = null;
  /** @type {Promise<any> | null} */
  let inflight = null;
  // Bounded existence caches so arbitrary peer ids cannot drive unbounded auth.getUser calls.
  const known = createTtlSet({
    ttlMs: cacheTtlMs > 0 ? Math.max(cacheTtlMs, 5 * 60_000) : 0,
    maxSize: 10_000,
    now,
  });
  const unknown = createTtlSet({ ttlMs: negativeCacheTtlMs, maxSize: 10_000, now });
  let generation = 0;

  const fresh = () => cache !== null && now() - cache.at < cacheTtlMs;

  async function loadDirectory() {
    const startedGeneration = generation;
    const users = new Map();
    let pageToken;
    for (let page = 0; page < MAX_DIRECTORY_PAGES; page += 1) {
      const result = await auth.listUsers(LIST_USERS_PAGE_SIZE, pageToken);
      for (const record of result.users) {
        if (record.disabled || record.uid === BUDDY_ID) continue;
        users.set(record.uid, {
          ...toPublicUser({
            uid: record.uid,
            name: record.displayName,
            email: record.email,
            picture: record.photoURL,
          }),
          lastSeen: null,
        });
      }
      pageToken = result.pageToken;
      if (!pageToken) break;
      if (page === MAX_DIRECTORY_PAGES - 1) {
        logger.warn({ pages: MAX_DIRECTORY_PAGES }, 'user directory truncated');
      }
    }
    const profiles = await db.collection('users').get();
    for (const doc of profiles.docs) {
      const entry = users.get(doc.id);
      const lastSeen = doc.get('lastSeen');
      if (entry && typeof lastSeen === 'number') entry.lastSeen = lastSeen;
    }
    if (startedGeneration === generation) cache = { at: now(), users };
    return users;
  }

  /**
   * All enabled users with their stored lastSeen. Cached for `cacheTtlMs`.
   */
  async function getDirectory() {
    if (fresh()) return /** @type {NonNullable<typeof cache>} */ (cache).users;
    if (!inflight) {
      inflight = loadDirectory().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  /**
   * Whether `uid` is an existing, enabled Firebase Auth user. Answers from the fresh directory
   * cache when there is one, then from the positive/negative caches, and only then asks Auth.
   * @param {string} uid
   */
  async function exists(uid) {
    if (uid === BUDDY_ID) return false;
    if (fresh()) return /** @type {NonNullable<typeof cache>} */ (cache).users.has(uid);
    if (known.has(uid)) return true;
    if (unknown.has(uid)) return false;
    const record = await auth.getUser(uid);
    const ok = Boolean(record) && !record.disabled;
    if (ok) known.add(uid);
    else unknown.add(uid);
    return ok;
  }

  function invalidate() {
    generation += 1;
    cache = null;
  }

  /**
   * Upserts users/{uid} from verified token claims. New users invalidate the directory cache so
   * they appear in contact lists immediately.
   * @param {{ uid: string, name: string, email: string | null, picture: string | null }} user
   */
  async function upsertProfile(user) {
    if (cache && !cache.users.has(user.uid)) invalidate();
    unknown.delete(user.uid);
    known.add(user.uid);
    await db
      .collection('users')
      .doc(user.uid)
      .set(
        { name: user.name, email: user.email, picture: user.picture, updatedAt: now() },
        { merge: true },
      );
  }

  /**
   * @param {string} uid
   * @param {number} at
   */
  async function setLastSeen(uid, at) {
    if (cache) {
      const entry = cache.users.get(uid);
      if (entry) entry.lastSeen = at;
    }
    await db.collection('users').doc(uid).set({ lastSeen: at }, { merge: true });
  }

  return {
    getDirectory,
    exists,
    upsertProfile,
    setLastSeen,
    reset() {
      invalidate();
      known.clear();
      unknown.clear();
    },
  };
}

module.exports = { createUserService };
