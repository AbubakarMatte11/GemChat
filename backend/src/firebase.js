'use strict';

const { AppError } = require('./lib/errors');

/** Error codes that mean the token itself is unacceptable: the client must sign in again. */
const TOKEN_ERROR_CODES = new Set([
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/user-disabled',
  'auth/user-not-found',
  'auth/invalid-id-token',
]);

/**
 * firebase-admin reports failures to fetch Google's public signing keys (network/DNS outage,
 * non-200 from the certs endpoint) as `auth/argument-error`, the same code as a malformed token.
 * Those must not become 401s, or a transient outage signs every user out.
 */
const KEY_FETCH_FAILURE =
  /fetching public keys|error while making request|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|socket hang up|network|timed? ?out/i;

/**
 * Classifies an error thrown by firebase-admin's verifyIdToken.
 * @param {unknown} err
 * @returns {'unauthorized' | 'unavailable'}
 */
function classifyVerifyError(err) {
  const e = /** @type {any} */ (err);
  const code = typeof e?.code === 'string' ? e.code : '';
  const message = typeof e?.message === 'string' ? e.message : '';
  if (TOKEN_ERROR_CODES.has(code)) return 'unauthorized';
  if (code === 'auth/argument-error' || code === 'auth/invalid-argument') {
    return KEY_FETCH_FAILURE.test(message) ? 'unavailable' : 'unauthorized';
  }
  // auth/internal-error, app/network-error, unknown failures: retryable.
  return 'unavailable';
}

/**
 * Production dependencies backed by firebase-admin (Auth + Firestore).
 * @param {import('./config').Config} config
 */
function createFirebaseDeps(config) {
  const { initializeApp, cert, applicationDefault, deleteApp } = require('firebase-admin/app');
  const { getAuth } = require('firebase-admin/auth');
  const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');

  const { credentials, projectId } = config.firebase;
  const app = initializeApp({
    credential: credentials ? cert(credentials) : applicationDefault(),
    ...(projectId ? { projectId } : {}),
  });
  const db = getFirestore(app);
  const adminAuth = getAuth(app);

  return {
    db,
    FieldValue,
    Timestamp,
    auth: {
      /**
       * Verifies signature, audience and expiry. With checkRevoked it also rejects tokens of
       * disabled users and revoked sessions, at the cost of an Auth API call, so only socket
       * handshakes and the periodic socket re-check ask for it. REST requests do not: a revoked
       * session keeps REST access until its ID token expires (at most 1 h).
       * @param {string} token
       * @param {{ checkRevoked?: boolean }} [options]
       */
      async verifyIdToken(token, { checkRevoked = false } = {}) {
        let decoded;
        try {
          decoded = await adminAuth.verifyIdToken(token, checkRevoked);
        } catch (err) {
          if (classifyVerifyError(err) === 'unauthorized') {
            throw new AppError('unauthorized', 'Invalid or expired token', { cause: err });
          }
          throw new AppError('unavailable', 'Could not verify the token, please retry', {
            cause: err,
          });
        }
        return {
          uid: decoded.uid,
          name: typeof decoded.name === 'string' ? decoded.name : null,
          email: typeof decoded.email === 'string' ? decoded.email : null,
          picture: typeof decoded.picture === 'string' ? decoded.picture : null,
          exp: typeof decoded.exp === 'number' ? decoded.exp : null,
        };
      },
      /** @param {number} maxResults @param {string} [pageToken] */
      listUsers(maxResults, pageToken) {
        return adminAuth.listUsers(maxResults, pageToken);
      },
      /** @param {string} uid */
      async getUser(uid) {
        try {
          return await adminAuth.getUser(uid);
        } catch (err) {
          const code = /** @type {any} */ (err)?.code;
          if (code === 'auth/user-not-found' || code === 'auth/invalid-uid') return null;
          throw err;
        }
      },
    },
    async close() {
      await deleteApp(app);
    },
  };
}

module.exports = { createFirebaseDeps, classifyVerifyError };
