'use strict';

const { io: ioClient } = require('socket.io-client');

const { loadConfig } = require('../../src/config');
const { createLogger } = require('../../src/lib/logger');
const { createServer } = require('../../src/server');
const { createMockDeps } = require('../../src/testing/mock-deps');
const { mockToken, SEED_USERS } = require('../../src/testing/fake-auth');

const [ALICE, BOB, CAROL] = SEED_USERS;
const tokens = {
  alice: mockToken(ALICE),
  bob: mockToken(BOB),
  carol: mockToken(CAROL),
};

function testConfig(env = {}) {
  return loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', ...env }, { mock: true });
}

/**
 * Starts the real server with in-memory fakes on an ephemeral port.
 * @param {{ limits?: object, aiDelayMs?: number, ai?: any, authPageSize?: number, config?: any }} [options]
 */
async function startTestServer({ limits = {}, aiDelayMs = 20, ai, authPageSize, config } = {}) {
  const cfg = config ?? testConfig();
  const logger = createLogger({ level: 'silent' });
  const deps = createMockDeps({
    config: cfg,
    logger,
    aiDelayMs,
    ai,
    authPageSize,
    limits: {
      http: { limit: 100_000, windowMs: 60_000 },
      send: { limit: 100_000, windowMs: 10_000 },
      presenceGraceMs: 30,
      ...limits,
    },
  });
  const server = createServer(deps);
  const port = await server.listen(0);
  const url = `http://127.0.0.1:${port}`;
  /** @type {import('socket.io-client').Socket[]} */
  const clients = [];

  /**
   * Connects a socket.io client and resolves once connected (rejects on connect_error).
   * @param {string | undefined | null} token
   */
  function connect(token) {
    const socket = ioClient(url, {
      auth: token === undefined ? {} : { token },
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      timeout: 3000,
    });
    clients.push(socket);
    return new Promise((resolve, reject) => {
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', (err) => {
        socket.close();
        reject(err);
      });
    });
  }

  async function close() {
    for (const c of clients) c.close();
    await server.services.aiService.idle();
    await server.close();
  }

  return { server, deps, url, port, connect, close, services: server.services };
}

/**
 * Emits with an acknowledgement and resolves with the ack payload.
 * @param {import('socket.io-client').Socket} socket
 * @param {string} event
 * @param {unknown} payload
 */
function emitAck(socket, event, payload) {
  return socket.timeout(3000).emitWithAck(event, payload);
}

/**
 * Resolves with the first `event` payload matching `predicate`.
 * @param {import('socket.io-client').Socket} socket
 * @param {string} event
 * @param {(payload: any) => boolean} [predicate]
 * @param {number} [timeoutMs]
 */
function waitFor(socket, event, predicate = () => true, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for "${event}"`));
    }, timeoutMs);
    function listener(payload) {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      socket.off(event, listener);
      resolve(payload);
    }
    socket.on(event, listener);
  });
}

/**
 * Records every payload of `event` on `socket`.
 * @param {import('socket.io-client').Socket} socket
 * @param {string} event
 */
function record(socket, event) {
  const list = [];
  socket.on(event, (p) => list.push(p));
  return list;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Polls `check` until it returns truthy.
 * @param {() => unknown} check
 */
async function eventually(check, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('Condition not met in time');
    await sleep(10);
  }
}

module.exports = {
  ALICE,
  BOB,
  CAROL,
  tokens,
  testConfig,
  startTestServer,
  emitAck,
  waitFor,
  record,
  sleep,
  eventually,
  mockToken,
};
