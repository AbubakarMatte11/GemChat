'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { io: ioClient } = require('socket.io-client');

const {
  startTestServer,
  tokens,
  record,
  sleep,
  eventually,
  mockToken,
  testConfig,
} = require('./support/harness');

/** @type {Awaited<ReturnType<typeof startTestServer>> | null} */
let t = null;
afterEach(async () => {
  await t?.close();
  t = null;
});

const rejectsWith = (promise, message) => assert.rejects(promise, (err) => err.message === message);

describe('connection limits', () => {
  it('limits connection attempts per user → rate_limited', async () => {
    t = await startTestServer({ limits: { connectionsPerUser: { limit: 3, windowMs: 10_000 } } });
    for (let i = 0; i < 3; i += 1) (await t.connect(tokens.alice)).close();
    await rejectsWith(t.connect(tokens.alice), 'rate_limited');
    (await t.connect(tokens.bob)).close(); // other users unaffected
  });

  it('caps concurrent sockets per user → rate_limited', async () => {
    t = await startTestServer({ limits: { maxSocketsPerUser: 2 } });
    const a = await t.connect(tokens.alice);
    await t.connect(tokens.alice);
    await rejectsWith(t.connect(tokens.alice), 'rate_limited');
    a.close();
    await eventually(() => t.services.presence.socketCount('alice') === 1);
    await t.connect(tokens.alice);
  });

  it('limits handshakes per IP before verifying tokens', async () => {
    t = await startTestServer({ limits: { handshakesPerIp: { limit: 2, windowMs: 10_000 } } });
    await t.connect(tokens.alice);
    await t.connect(tokens.bob);
    const before = t.deps.auth.calls.verifyIdToken;
    await rejectsWith(t.connect(tokens.carol), 'rate_limited');
    assert.equal(t.deps.auth.calls.verifyIdToken, before);
  });

  it('keys the IP limit on the trusted proxy hop of X-Forwarded-For', async () => {
    t = await startTestServer({
      config: { ...testConfig(), trustProxy: 1 },
      limits: { handshakesPerIp: { limit: 1, windowMs: 10_000 } },
    });
    const connectFrom = (xff, token) =>
      new Promise((resolve, reject) => {
        const s = ioClient(t.url, {
          auth: { token },
          transports: ['websocket'],
          forceNew: true,
          reconnection: false,
          extraHeaders: { 'x-forwarded-for': xff },
        });
        s.once('connect', () => resolve(s));
        s.once('connect_error', (err) => {
          s.close();
          reject(err);
        });
      });
    const s1 = await connectFrom('203.0.113.1', tokens.alice);
    const s2 = await connectFrom('203.0.113.2', tokens.bob);
    // A forged left-most entry does not give a fresh budget.
    await rejectsWith(connectFrom('9.9.9.9, 203.0.113.1', tokens.carol), 'rate_limited');
    s1.close();
    s2.close();
  });
});

describe('presence coalescing', () => {
  it('a reconnect within the grace period broadcasts nothing (no reload flicker)', async () => {
    t = await startTestServer({ limits: { presenceGraceMs: 300 } });
    const bob = await t.connect(tokens.bob);
    const updates = record(bob, 'presence:update');
    const a1 = await t.connect(tokens.alice);
    await eventually(() => updates.length === 1);
    a1.close();
    await sleep(50);
    assert.equal(t.services.presence.isOnline('alice'), true); // still within grace
    await t.connect(tokens.alice); // "page reload"
    await sleep(400);
    assert.deepEqual(
      updates.map((u) => u.online),
      [true],
    );
    assert.equal(t.deps.db.dump('users/alice')?.lastSeen, undefined);
  });

  it('goes offline (broadcast + lastSeen) only after the grace period', async () => {
    t = await startTestServer({ limits: { presenceGraceMs: 200 } });
    const bob = await t.connect(tokens.bob);
    const updates = record(bob, 'presence:update');
    const alice = await t.connect(tokens.alice);
    await eventually(() => updates.length === 1);
    const closedAt = Date.now();
    alice.close();
    await eventually(() => updates.length === 2);
    assert.ok(Date.now() - closedAt >= 150);
    assert.equal(updates[1].online, false);
    await eventually(() => t.deps.db.dump('users/alice')?.lastSeen === updates[1].lastSeen);
  });

  it('40 rapid connect/disconnect cycles cause at most one online broadcast', async () => {
    t = await startTestServer({
      limits: {
        presenceGraceMs: 500,
        connectionsPerUser: { limit: 1000, windowMs: 10_000 },
        handshakesPerIp: { limit: 1000, windowMs: 10_000 },
      },
    });
    const bob = await t.connect(tokens.bob);
    const updates = record(bob, 'presence:update');
    let upserts = 0;
    const original = t.services.users.upsertProfile;
    t.services.users.upsertProfile = async (u) => {
      if (u.uid === 'alice') upserts += 1;
      return original(u);
    };
    for (let i = 0; i < 40; i += 1) (await t.connect(tokens.alice)).close();
    await sleep(100);
    assert.equal(updates.filter((u) => u.userId === 'alice' && u.online).length, 1);
    assert.equal(upserts, 1); // later runs are coalesced into the throttle window
  });
});

describe('connect work throttle', () => {
  it('profile upsert / pending deliveries run once per window, with one trailing run', async () => {
    t = await startTestServer({ limits: { connectWorkWindowMs: 150, presenceGraceMs: 1000 } });
    let deliveries = 0;
    const original = t.services.chat.deliverPending;
    t.services.chat.deliverPending = async (uid) => {
      deliveries += 1;
      return original(uid);
    };
    const tabs = [];
    for (let i = 0; i < 5; i += 1) tabs.push(await t.connect(tokens.alice));
    assert.equal(deliveries, 1);
    await sleep(250);
    assert.equal(deliveries, 2); // trailing run picks up anything sent in between
    for (const s of tabs) s.close();
  });
});

describe('mock token helper', () => {
  it('builds tokens the fake verifier accepts', async () => {
    t = await startTestServer();
    const s = await t.connect(mockToken({ uid: 'zed', name: 'Zed' }));
    s.close();
  });
});
