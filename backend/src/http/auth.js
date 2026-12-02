'use strict';

const { AppError, unauthorized, unavailable } = require('../lib/errors');
const { toPublicUser } = require('../lib/validation');

const MAX_TOKEN_LENGTH = 8192;

/**
 * Verifies a Firebase ID token.
 *
 * Errors: `unauthorized` for missing/invalid/expired tokens (the client should sign in again or
 * refresh its token); `unavailable` when verification itself failed (e.g. Google's signing keys
 * could not be fetched) — retryable, the client must NOT sign the user out.
 *
 * @param {{ verifyIdToken(token: string, options?: { checkRevoked?: boolean }): Promise<{ uid: string, name?: unknown, email?: unknown, picture?: unknown, exp?: unknown }> }} auth
 * @param {unknown} token
 * @param {{ checkRevoked?: boolean }} [options] checkRevoked: also reject tokens of users who
 *   were disabled or whose sessions were revoked (costs one Auth API call)
 * @returns {Promise<{ user: { uid: string, name: string, email: string | null, picture: string | null }, exp: number | null }>}
 *   exp: token expiry in epoch seconds, when known
 */
async function authenticate(auth, token, { checkRevoked = false } = {}) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw unauthorized('Missing or invalid token');
  }
  let claims;
  try {
    claims = await auth.verifyIdToken(token, { checkRevoked });
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unavailable('Could not verify the token, please retry');
  }
  if (!claims || typeof claims.uid !== 'string' || claims.uid.length === 0) {
    throw unauthorized('Invalid token');
  }
  const exp = typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : null;
  return { user: toPublicUser(claims), exp };
}

/**
 * Express middleware: requires `Authorization: Bearer <token>`, sets `req.user`.
 * @param {Parameters<typeof authenticate>[0]} auth
 */
function requireAuth(auth) {
  return async function authMiddleware(req, _res, next) {
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match) throw unauthorized('Missing bearer token');
    req.user = (await authenticate(auth, match[1])).user;
    next();
  };
}

module.exports = { authenticate, requireAuth };
