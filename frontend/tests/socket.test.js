import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from '../js/socket.js';

/** Minimal stand-in for a Socket.IO client socket. */
class FakeSocket {
  constructor(options) {
    this.options = options;
    this.handlers = new Map();
    this.connected = false;
    this.active = false;
    this.connectCalls = 0;
    this.disconnectCalls = 0;
    this.handshakes = [];
  }
  on(event, fn) {
    this.handlers.set(event, fn);
  }
  fire(event, arg) {
    this.handlers.get(event)?.(arg);
  }
  connect() {
    this.connectCalls++;
    this.active = true;
    // Like the real client: run the auth function when the transport opens.
    this.options.auth((data) => this.handshakes.push(data));
  }
  disconnect() {
    this.disconnectCalls++;
    this.active = false;
    this.connected = false;
  }
  /** Server rejected the handshake (middleware error): real sockets stop reconnecting. */
  reject(message) {
    this.active = false;
    this.fire('connect_error', new Error(message));
  }
  accept() {
    this.connected = true;
    this.fire('connect');
  }
}

const flush = () => new Promise((r) => setImmediate(r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function setup({ tokens }) {
  const calls = { statuses: [], unauthorized: 0, tokenForce: [] };
  let fake;
  const queue = [...tokens];
  const api = createSocket({
    url: 'http://x',
    retryBaseMs: 5,
    retryMaxMs: 20,
    ioImpl: (url, options) => (fake = new FakeSocket(options)),
    getToken: (force) => {
      calls.tokenForce.push(Boolean(force));
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    onStatus: (s) => calls.statuses.push(s),
    onUnauthorized: () => calls.unauthorized++,
  });
  return { api, calls, fake: () => fake };
}

describe('socket failure policy', () => {
  let api;
  beforeEach(() => {
    api = null;
  });
  afterEach(() => api?.disconnect());

  test('a token failure never sends an empty handshake; it retries with backoff', async () => {
    const offline = Object.assign(new Error('offline'), { code: 'auth/network-request-failed' });
    const ctx = setup({ tokens: [offline, offline, 'tok'] });
    api = ctx.api;
    const sock = ctx.fake();
    sock.connect();
    await flush();
    assert.deepEqual(sock.handshakes, [], 'no handshake without a token');
    assert.ok(sock.disconnectCalls >= 1);
    assert.ok(ctx.calls.statuses.includes('reconnecting'));
    await wait(60); // two backoff rounds
    await flush();
    assert.deepEqual(sock.handshakes, [{ token: 'tok' }]);
    assert.equal(ctx.calls.unauthorized, 0);
  });

  test('"unavailable" is transient: no sign-out, retried', async () => {
    const ctx = setup({ tokens: ['tok'] });
    api = ctx.api;
    const sock = ctx.fake();
    sock.connect();
    await flush();
    for (let i = 0; i < 4; i++) {
      const before = sock.connectCalls;
      sock.reject('unavailable');
      await wait(30);
      assert.ok(sock.connectCalls > before, 'retried after backoff');
    }
    assert.equal(ctx.calls.unauthorized, 0);
    sock.accept();
    assert.equal(ctx.calls.statuses.at(-1), 'connected');
  });

  test('unauthorized → one forced refresh; persistent unauthorized → sign out', async () => {
    const ctx = setup({ tokens: ['tok'] });
    api = ctx.api;
    const sock = ctx.fake();
    sock.connect();
    await flush();
    sock.reject('unauthorized');
    await flush();
    assert.equal(ctx.calls.unauthorized, 0);
    assert.equal(ctx.calls.tokenForce.at(-1), true, 'second attempt force-refreshes the token');
    sock.reject('unauthorized');
    assert.equal(ctx.calls.unauthorized, 1);
  });

  test('unauthorized then success resets the one-retry budget', async () => {
    const ctx = setup({ tokens: ['tok'] });
    api = ctx.api;
    const sock = ctx.fake();
    sock.connect();
    await flush();
    sock.reject('unauthorized');
    await flush();
    sock.accept();
    sock.reject('unauthorized');
    await flush();
    assert.equal(ctx.calls.unauthorized, 0);
  });

  test('a failed forced refresh is transient, not a sign-out', async () => {
    const offline = new Error('offline');
    const ctx = setup({ tokens: ['tok', offline, 'tok2'] });
    api = ctx.api;
    const sock = ctx.fake();
    sock.connect();
    await flush();
    sock.reject('unauthorized'); // → forced refresh, which fails (offline)
    await flush();
    assert.equal(ctx.calls.unauthorized, 0);
    await wait(30);
    await flush();
    assert.equal(ctx.calls.tokenForce.at(-1), true, 'still forcing the refresh on retry');
    assert.deepEqual(sock.handshakes.at(-1), { token: 'tok2' });
  });
});
