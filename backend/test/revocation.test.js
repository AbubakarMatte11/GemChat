'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestServer,
  testConfig,
  tokens,
  sleep,
  eventually,
  mockToken,
} = require('./support/harness');
const { AppError } = require('../src/lib/errors');

/** Resolves with the disconnect reason; rejects if the server does not disconnect in time. */
const disconnected = (socket, timeoutMs = 2000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket was not disconnected')), timeoutMs);
    socket.once('disconnect', (reason) => {
      clearTimeout(timer);
      resolve(reason);
    });
  });

describe('token revocation (sockets)', { timeout: 20_000 }, () => {
  let t;
  before(async () => {
    t = await startTestServer({ limits: { revocationCheckMs: 50 } });
  });
  after(async () => {
    await t.close();
  });
  beforeEach(() => {
    t.deps.onReset();
    t.services.reset();
  });
  afterEach(async () => {
    await eventually(() => t.server.io.of('/').sockets.size === 0);
  });

  describe('handshake', () => {
    it('rejects a revoked session as "unauthorized"', async () => {
      t.deps.auth.revokeRefreshTokens('alice');
      await assert.rejects(t.connect(tokens.alice), (err) => err.message === 'unauthorized');
    });

    it('accepts a token from a sign-in after the revocation', async () => {
      t.deps.auth.revokeRefreshTokens('alice');
      const authTime = Math.floor(Date.now() / 1000);
      const socket = await t.connect(mockToken({ uid: 'alice', name: 'Alice', authTime }));
      assert.equal(socket.connected, true);
      socket.close();
    });

    it('rejects a disabled user as "unauthorized"', async () => {
      t.deps.auth.setDisabled('bob', true);
      await assert.rejects(t.connect(tokens.bob), (err) => err.message === 'unauthorized');
    });
  });

  describe('open sockets', () => {
    it('are disconnected by the server once the session is revoked', async () => {
      const socket = await t.connect(tokens.alice);
      const other = await t.connect(tokens.bob);
      const reason = disconnected(socket);
      t.deps.auth.revokeRefreshTokens('alice');
      assert.equal(await reason, 'io server disconnect');
      await sleep(150); // several more checks: other users are unaffected
      assert.equal(other.connected, true);
      other.close();
    });

    it('are disconnected by the server once the user is disabled', async () => {
      const socket = await t.connect(tokens.alice);
      const reason = disconnected(socket);
      t.deps.auth.setDisabled('alice', true);
      assert.equal(await reason, 'io server disconnect');
    });

    it('stay connected while Auth is unreachable, and keep being checked afterwards', async () => {
      const socket = await t.connect(tokens.alice);
      const original = t.deps.auth.verifyIdToken;
      let failures = 0;
      try {
        t.deps.auth.verifyIdToken = async () => {
          failures += 1;
          throw new AppError('unavailable', 'auth backend down');
        };
        await eventually(() => failures >= 3);
        assert.equal(socket.connected, true);
      } finally {
        t.deps.auth.verifyIdToken = original;
      }
      const reason = disconnected(socket);
      t.deps.auth.revokeRefreshTokens('alice');
      assert.equal(await reason, 'io server disconnect');
    });

    it('stop being checked after they disconnect', async () => {
      const socket = await t.connect(tokens.alice);
      socket.close();
      await eventually(() => t.server.io.of('/').sockets.size === 0);
      const before = t.deps.auth.calls.checkRevoked;
      await sleep(200);
      assert.equal(t.deps.auth.calls.checkRevoked, before);
    });
  });

  it('REST requests do not pay for the revocation check', async () => {
    const before = t.deps.auth.calls.checkRevoked;
    const res = await fetch(`${t.url}/api/me`, {
      headers: { authorization: `Bearer ${tokens.alice}` },
    });
    assert.equal(res.status, 200);
    assert.equal(t.deps.auth.calls.checkRevoked, before);
  });
});

describe('token revocation turned off (TOKEN_REVOCATION_CHECK_MINUTES=0)', () => {
  let t;
  before(async () => {
    t = await startTestServer({ config: testConfig({ TOKEN_REVOCATION_CHECK_MINUTES: '0' }) });
  });
  after(async () => {
    await t.close();
  });

  it('neither the handshake nor open sockets check for revocation', async () => {
    t.deps.auth.revokeRefreshTokens('alice');
    const socket = await t.connect(tokens.alice);
    await sleep(100);
    assert.equal(socket.connected, true);
    assert.equal(t.deps.auth.calls.checkRevoked, 0);
    socket.close();
  });
});
