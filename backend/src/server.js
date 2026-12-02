'use strict';

const http = require('node:http');

const { createApp } = require('./app');
const { attachSocket } = require('./socket');
const { createServices } = require('./services');

/**
 * Everything the server needs from the outside world. Production builds these from
 * firebase-admin and @google/genai (see firebase.js, gemini.js); tests and the mock server use
 * in-memory fakes (see src/testing).
 *
 * @typedef {object} Deps
 * @property {import('./config').Config} config
 * @property {import('pino').Logger} logger
 * @property {any} db Firestore (or the in-memory fake)
 * @property {{ increment(n: number): unknown }} FieldValue
 * @property {{ fromMillis(ms: number): unknown }} Timestamp
 * @property {{
 *   verifyIdToken(token: string, options?: { checkRevoked?: boolean }): Promise<{ uid: string, name?: string | null, email?: string | null, picture?: string | null, exp?: number | null }>,
 *   listUsers(maxResults: number, pageToken?: string): Promise<{ users: Array<{ uid: string, displayName?: string, email?: string, photoURL?: string, disabled?: boolean }>, pageToken?: string }>,
 *   getUser(uid: string): Promise<{ uid: string, disabled?: boolean } | null>,
 * }} auth verifyIdToken must throw AppError('unauthorized') for invalid tokens and
 *   AppError('unavailable') when verification itself failed (any other error is treated as
 *   unavailable too); `exp` is the token expiry in epoch seconds. With `checkRevoked` it also
 *   throws AppError('unauthorized') for disabled users and revoked sessions. getUser resolves
 *   null for unknown users.
 * @property {{ generate(req: { systemInstruction: string, contents: Array<{ role: string, parts: Array<{ text: string }> }>, signal?: AbortSignal }): Promise<string> }} ai
 * @property {{
 *   http?: { limit: number, windowMs: number },
 *   events?: { limit: number, windowMs: number },
 *   typing?: { limit: number, windowMs: number },
 *   send?: { limit: number, windowMs: number },
 *   ai?: { limit: number, windowMs: number },
 *   aiTimeoutMs?: number,
 *   handshakesPerIp?: { limit: number, windowMs: number },
 *   connectionsPerUser?: { limit: number, windowMs: number },
 *   maxSocketsPerUser?: number,
 *   presenceGraceMs?: number,
 *   connectWorkWindowMs?: number,
 *   revocationCheckMs?: number,
 * }} [limits] overrides for rate limits/timeouts (tests, mock server)
 */

/**
 * Creates the HTTP + Socket.IO server (not yet listening).
 * @param {Deps} deps
 * @param {{ staticDir?: string, browserAuthDir?: string, testRoutes?: boolean }} [options]
 *   mock server only
 */
function createServer(deps, options = {}) {
  const services = createServices(deps);
  /** @type {{ io: import('socket.io').Server, close(): void } | null} */
  let socketLayer = null;

  const testRoutes = options.testRoutes
    ? {
        async reset() {
          // Disconnect everyone first so their disconnect handlers run before state is wiped.
          socketLayer?.io.disconnectSockets(true);
          await new Promise((resolve) => setImmediate(resolve));
          services.reset();
          await deps.onReset?.();
        },
      }
    : undefined;

  const app = createApp(
    { ...deps, services },
    {
      staticDir: options.staticDir,
      browserAuthDir: options.browserAuthDir,
      testRoutes: testRoutes,
    },
  );
  const httpServer = http.createServer(app);
  httpServer.headersTimeout = 20_000;
  httpServer.requestTimeout = 30_000;
  httpServer.keepAliveTimeout = 65_000; // above typical load-balancer idle timeouts
  socketLayer = attachSocket(httpServer, { ...deps, services });
  const { io } = socketLayer;

  let closing = null;

  return {
    app,
    httpServer,
    io,
    services,
    /**
     * @param {number} [port]
     * @param {string} [host] interface to bind (default: all interfaces)
     * @returns {Promise<number>} the bound port
     */
    listen(port = deps.config.port, host) {
      return new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject);
          const address = httpServer.address();
          resolve(typeof address === 'object' && address ? address.port : port);
        });
      });
    },
    /** Stops accepting connections, disconnects sockets, aborts AI calls, drains writes. Idempotent. */
    close() {
      if (!closing) {
        closing = (async () => {
          await new Promise((resolve) => {
            // Disconnects all sockets (their handlers run now) and closes the HTTP server.
            io.close(() => resolve(undefined));
            httpServer.closeIdleConnections?.();
          });
          // Aborts in-flight AI calls and waits for background writes such as lastSeen.
          await services.close();
          socketLayer?.close();
        })();
      }
      return closing;
    },
  };
}

module.exports = { createServer };
