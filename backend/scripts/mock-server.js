'use strict';

/**
 * Mock server for local development and the E2E suite: the real app/socket code with in-memory
 * Firestore, Auth and AI fakes. Serves ../frontend on the same origin, with local stand-ins
 * for the Firebase Auth SDK (sign in by picking a demo user — one per browser tab), and exposes
 * POST /__test__/reset. Never use in production.
 *
 * Auth tokens: `mock:` + base64url(JSON.stringify({ uid, name, email, picture })).
 * Env: PORT (default 3001), HOST (default 127.0.0.1 — tokens are forgeable, so the mock server
 * is not reachable from other machines unless you opt in), MOCK_AI_DELAY_MS (default 300),
 * LOG_LEVEL.
 */

const fs = require('node:fs');
const path = require('node:path');

const { loadConfig, ConfigError } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const { createServer } = require('../src/server');
const { createMockDeps } = require('../src/testing/mock-deps');
const { handleShutdown, handleFatalErrors } = require('../src/main');

const FRONTEND_DIR = path.resolve(__dirname, '../../frontend');
const BROWSER_AUTH_DIR = path.resolve(__dirname, '../src/testing/browser');
const DEFAULT_HOST = '127.0.0.1';

/** Looser connection limits: the E2E suite opens many sockets from one IP and user. */
const MOCK_LIMITS = Object.freeze({
  handshakesPerIp: { limit: 1000, windowMs: 60_000 },
  connectionsPerUser: { limit: 60, windowMs: 10_000 },
  http: { limit: 5000, windowMs: 60_000 },
});

/**
 * @param {{ env?: NodeJS.ProcessEnv, port?: number }} [options]
 */
async function startMockServer({ env = process.env, port } = {}) {
  const config = loadConfig({ ...env, NODE_ENV: 'development' }, { mock: true });
  const logger = createLogger({ level: config.logLevel, name: 'gemchat-mock' });
  const delay = env.MOCK_AI_DELAY_MS === undefined ? 300 : Number(env.MOCK_AI_DELAY_MS);
  if (!Number.isFinite(delay) || delay < 0) {
    throw new ConfigError([`MOCK_AI_DELAY_MS must be a non-negative number`]);
  }
  const deps = createMockDeps({ config, logger, aiDelayMs: delay, limits: MOCK_LIMITS });
  const staticDir = fs.existsSync(FRONTEND_DIR) ? FRONTEND_DIR : undefined;
  const server = createServer(deps, {
    staticDir,
    browserAuthDir: staticDir ? BROWSER_AUTH_DIR : undefined,
    testRoutes: true,
  });
  const host = env.HOST && env.HOST.trim() ? env.HOST.trim() : DEFAULT_HOST;
  const bound = await server.listen(port ?? config.port, host);
  return { server, deps, port: bound, host, logger, staticDir };
}

if (require.main === module) {
  startMockServer()
    .then(({ server, port, host, logger, staticDir }) => {
      handleFatalErrors(logger);
      handleShutdown(server, logger);
      logger.info({ port, host, staticDir: staticDir ?? null }, 'mock server started');
      console.log(`mock server listening on http://localhost:${port}`);
    })
    .catch((err) => {
      console.error(err instanceof ConfigError ? err.message : err);
      process.exit(1);
    });
}

module.exports = { startMockServer, FRONTEND_DIR, MOCK_LIMITS };
