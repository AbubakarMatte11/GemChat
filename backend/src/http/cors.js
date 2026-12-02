'use strict';

const LOCALHOST_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

/**
 * Origin check shared by Express CORS and Socket.IO: exact allowlist from CORS_ORIGINS, plus any
 * http://localhost:* origin outside production.
 * @param {{ corsOrigins: readonly string[], allowLocalhostOrigins: boolean }} config
 */
function createOriginCheck(config) {
  const allowed = new Set(config.corsOrigins);
  /** @param {string | undefined} origin */
  return function isAllowedOrigin(origin) {
    if (!origin) return true; // same-origin and non-browser clients send no Origin header
    if (allowed.has(origin)) return true;
    return config.allowLocalhostOrigins && LOCALHOST_ORIGIN.test(origin);
  };
}

/**
 * Options for the `cors` package and Socket.IO's `cors` option.
 * @param {(origin: string | undefined) => boolean} isAllowedOrigin
 */
function corsOptions(isAllowedOrigin) {
  return {
    origin(origin, callback) {
      callback(null, isAllowedOrigin(origin));
    },
    methods: ['GET', 'POST'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 600,
  };
}

module.exports = { createOriginCheck, corsOptions };
