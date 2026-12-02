'use strict';

/**
 * Fake Firebase Auth for tests and the mock server.
 *
 * Token format: `mock:` + base64url(JSON.stringify({ uid, name, email, picture, exp?, authTime? })).
 * Any user who presents a valid token is added to the fake user directory.
 *
 * Like firebase-admin, disabled users and revoked sessions are only rejected when
 * verifyIdToken is called with `{ checkRevoked: true }`.
 */

const { AppError } = require('../lib/errors');

const TOKEN_PREFIX = 'mock:';

const SEED_USERS = Object.freeze([
  Object.freeze({ uid: 'alice', name: 'Alice Johnson', email: 'alice@example.com', picture: null }),
  Object.freeze({ uid: 'bob', name: 'Bob Smith', email: 'bob@example.com', picture: null }),
  Object.freeze({ uid: 'carol', name: 'Carol Diaz', email: 'carol@example.com', picture: null }),
]);

/**
 * Builds a mock ID token for a user. `exp` (epoch seconds) is optional; without it the token
 * never expires. `authTime` (epoch seconds, default 0) is when the user signed in: the token is
 * revoked when revokeRefreshTokens() ran after it.
 * @param {{ uid: string, name?: string | null, email?: string | null, picture?: string | null, exp?: number, authTime?: number }} user
 */
function mockToken(user) {
  const claims = {
    uid: user.uid,
    name: user.name ?? null,
    email: user.email ?? null,
    picture: user.picture ?? null,
    ...(typeof user.exp === 'number' ? { exp: user.exp } : {}),
    ...(typeof user.authTime === 'number' ? { authTime: user.authTime } : {}),
  };
  return TOKEN_PREFIX + Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
}

/** @param {{ uid: string, name?: string|null, email?: string|null, picture?: string|null }} u */
function toRecord(u) {
  return {
    uid: u.uid,
    displayName: u.name ?? undefined,
    email: u.email ?? undefined,
    photoURL: u.picture ?? undefined,
    disabled: false,
    /** epoch seconds; sessions that signed in before this are revoked */
    tokensValidAfter: 0,
  };
}

/**
 * @param {{ seed?: ReadonlyArray<{ uid: string, name?: string|null, email?: string|null, picture?: string|null }>, pageSize?: number }} [options]
 *   pageSize caps listUsers pages (to exercise pagination in tests).
 */
function createFakeAuth({ seed = SEED_USERS, pageSize = 1000 } = {}) {
  /** @type {Map<string, ReturnType<typeof toRecord>>} */
  let users = new Map();
  const calls = { verifyIdToken: 0, checkRevoked: 0, listUsers: 0, getUser: 0 };

  function reset() {
    users = new Map(seed.map((u) => [u.uid, toRecord(u)]));
  }
  reset();

  function invalid() {
    return new AppError('unauthorized', 'Invalid or expired token');
  }

  return {
    calls,
    /**
     * @param {string} token
     * @param {{ checkRevoked?: boolean }} [options]
     */
    async verifyIdToken(token, { checkRevoked = false } = {}) {
      calls.verifyIdToken += 1;
      if (checkRevoked) calls.checkRevoked += 1;
      if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) throw invalid();
      let claims;
      try {
        claims = JSON.parse(Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url').toString());
      } catch {
        throw invalid();
      }
      if (
        !claims ||
        typeof claims !== 'object' ||
        typeof claims.uid !== 'string' ||
        claims.uid.length === 0 ||
        claims.uid.length > 128
      ) {
        throw invalid();
      }
      const exp = typeof claims.exp === 'number' ? claims.exp : null;
      if (exp !== null && exp * 1000 <= Date.now()) throw invalid();
      const user = {
        uid: claims.uid,
        name: typeof claims.name === 'string' ? claims.name : null,
        email: typeof claims.email === 'string' ? claims.email : null,
        picture: typeof claims.picture === 'string' ? claims.picture : null,
      };
      const existing = users.get(user.uid);
      if (checkRevoked && existing) {
        const authTime = typeof claims.authTime === 'number' ? claims.authTime : 0;
        if (existing.disabled || authTime < existing.tokensValidAfter) throw invalid();
      }
      if (!existing) users.set(user.uid, toRecord(user));
      return { ...user, exp };
    },
    /**
     * Same shape as firebase-admin's auth.listUsers().
     * @param {number} [maxResults]
     * @param {string} [pageToken]
     */
    async listUsers(maxResults = 1000, pageToken) {
      calls.listUsers += 1;
      const all = [...users.values()].sort((a, b) => (a.uid < b.uid ? -1 : 1));
      const start = pageToken ? Number(pageToken) : 0;
      const size = Math.min(maxResults, pageSize);
      const page = all.slice(start, start + size);
      const next = start + size < all.length ? String(start + size) : undefined;
      return { users: page.map((u) => ({ ...u })), pageToken: next };
    },
    /**
     * Resolves the auth record, or null when the user does not exist.
     * @param {string} uid
     */
    async getUser(uid) {
      calls.getUser += 1;
      const u = users.get(uid);
      return u ? { ...u } : null;
    },
    /** Test helper: remove a user (as if deleted in Firebase Auth). */
    removeUser(uid) {
      users.delete(uid);
    },
    /** Test helper: add or replace a user record. */
    addUser(user, { disabled = false } = {}) {
      users.set(user.uid, { ...toRecord(user), disabled });
    },
    /** Test helper: enable or disable an existing user. */
    setDisabled(uid, disabled) {
      const u = users.get(uid);
      if (u) u.disabled = disabled;
    },
    /**
     * Same as firebase-admin's auth.revokeRefreshTokens(): tokens of sessions that signed in
     * before now fail verification with checkRevoked.
     * @param {string} uid
     */
    revokeRefreshTokens(uid) {
      const u = users.get(uid);
      if (u) u.tokensValidAfter = Math.floor(Date.now() / 1000);
    },
    reset,
  };
}

module.exports = { createFakeAuth, mockToken, SEED_USERS, TOKEN_PREFIX };
