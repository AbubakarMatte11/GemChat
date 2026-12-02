'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { startTestServer, tokens, mockToken, testConfig } = require('./support/harness');
const { Timestamp } = require('../src/testing/fake-firestore');
const { createApp } = require('../src/app');
const { createServices } = require('../src/services');
const { createMockDeps } = require('../src/testing/mock-deps');
const { createLogger } = require('../src/lib/logger');
const { AppError } = require('../src/lib/errors');

const auth = (token) => ({ Authorization: `Bearer ${token}` });

describe('REST API', () => {
  let t;
  before(async () => {
    t = await startTestServer();
  });
  after(async () => {
    await t.close();
  });
  beforeEach(async () => {
    t.deps.onReset();
    t.services.reset();
  });

  const send = (from, peerId, text) =>
    t.services.chat.sendMessage(
      { uid: from, name: from[0].toUpperCase() + from.slice(1) },
      { peerId, text, clientId: `c-${text}` },
    );

  describe('health and errors', () => {
    it('GET /health needs no auth', async () => {
      const res = await request(t.server.app).get('/health').expect(200);
      assert.equal(res.body.status, 'ok');
      assert.equal(typeof res.body.uptime, 'number');
    });

    it('unknown routes give a JSON 404', async () => {
      const res = await request(t.server.app).get('/nope').expect(404);
      assert.deepEqual(res.body, { error: { code: 'not_found', message: 'Route not found' } });
      const api = await request(t.server.app).get('/api/nope').set(auth(tokens.alice)).expect(404);
      assert.equal(api.body.error.code, 'not_found');
    });

    it('sets security headers and no x-powered-by', async () => {
      const res = await request(t.server.app).get('/health');
      assert.equal(res.headers['x-powered-by'], undefined);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.ok(res.headers['x-request-id']);
    });

    it('CORS allows configured/localhost origins only', async () => {
      const ok = await request(t.server.app).get('/health').set('Origin', 'http://localhost:5173');
      assert.equal(ok.headers['access-control-allow-origin'], 'http://localhost:5173');
      const bad = await request(t.server.app).get('/health').set('Origin', 'https://evil.example');
      assert.equal(bad.headers['access-control-allow-origin'], undefined);
    });

    it('the central error handler hides internals', async () => {
      const original = t.services.repository.listConversations;
      t.services.repository.listConversations = async () => {
        throw new Error('secret connection string');
      };
      try {
        const res = await request(t.server.app)
          .get('/api/conversations')
          .set(auth(tokens.alice))
          .expect(500);
        assert.deepEqual(res.body, {
          error: { code: 'internal', message: 'Something went wrong' },
        });
        assert.doesNotMatch(res.text, /secret|stack|at /);
      } finally {
        t.services.repository.listConversations = original;
      }
    });
  });

  describe('authentication', () => {
    for (const [label, header] of [
      ['no header', undefined],
      ['wrong scheme', 'Basic abc'],
      ['empty bearer', 'Bearer '],
      ['bad token', 'Bearer not-a-token'],
      ['malformed mock token', 'Bearer mock:!!!'],
      ['token without uid', `Bearer mock:${Buffer.from('{"name":"x"}').toString('base64url')}`],
    ]) {
      it(`401 with ${label}`, async () => {
        const req = request(t.server.app).get('/api/me');
        if (header !== undefined) req.set('Authorization', header);
        const res = await req.expect(401);
        assert.equal(res.body.error.code, 'unauthorized');
      });
    }

    it('verifier outages give 503 unavailable with Retry-After, never 401', async () => {
      const original = t.deps.auth.verifyIdToken;
      try {
        t.deps.auth.verifyIdToken = async () => {
          throw new AppError('unavailable', 'Could not verify the token, please retry');
        };
        const res = await request(t.server.app).get('/api/me').set(auth(tokens.alice)).expect(503);
        assert.equal(res.body.error.code, 'unavailable');
        assert.equal(res.headers['retry-after'], '5');
        t.deps.auth.verifyIdToken = async () => {
          throw new Error('ECONNRESET');
        };
        const res2 = await request(t.server.app).get('/api/me').set(auth(tokens.alice)).expect(503);
        assert.equal(res2.body.error.code, 'unavailable');
      } finally {
        t.deps.auth.verifyIdToken = original;
      }
    });

    it('every /api route requires auth', async () => {
      for (const path of [
        '/api/me',
        '/api/contacts',
        '/api/conversations',
        '/api/conversations/bob/messages',
      ]) {
        await request(t.server.app).get(path).expect(401);
      }
    });
  });

  it('GET /api/me returns the caller from the token', async () => {
    const res = await request(t.server.app).get('/api/me').set(auth(tokens.alice)).expect(200);
    assert.deepEqual(res.body, {
      user: { uid: 'alice', name: 'Alice Johnson', email: 'alice@example.com', picture: null },
    });
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  it('GET /api/me falls back to the email local part for the name', async () => {
    const token = mockToken({ uid: 'u9', name: '', email: 'jane@x.com' });
    const res = await request(t.server.app).get('/api/me').set(auth(token)).expect(200);
    assert.equal(res.body.user.name, 'jane');
  });

  describe('GET /api/contacts', () => {
    it('Buddy first (isBot), caller excluded, sorted by name, only public fields', async () => {
      t.deps.auth.addUser({ uid: 'aaron', name: 'zed last', email: 'z@x.com' });
      t.deps.auth.addUser({ uid: 'zz', name: 'adam first', email: 'a@x.com' });
      const res = await request(t.server.app)
        .get('/api/contacts')
        .set(auth(tokens.bob))
        .expect(200);
      const { contacts } = res.body;
      assert.deepEqual(contacts[0], {
        uid: 'buddy-ai',
        name: 'Buddy',
        email: null,
        picture: null,
        online: true,
        lastSeen: null,
        isBot: true,
      });
      assert.deepEqual(
        contacts.map((c) => c.name),
        ['Buddy', 'adam first', 'Alice Johnson', 'Carol Diaz', 'zed last'],
      );
      assert.ok(!contacts.some((c) => c.uid === 'bob'));
      for (const c of contacts) {
        assert.deepEqual(Object.keys(c).sort(), [
          'email',
          'isBot',
          'lastSeen',
          'name',
          'online',
          'picture',
          'uid',
        ]);
      }
    });

    it('merges presence and stored lastSeen', async () => {
      await t.deps.db.collection('users').doc('carol').set({ lastSeen: 1234 });
      const socket = await t.connect(tokens.alice);
      try {
        const res = await request(t.server.app)
          .get('/api/contacts')
          .set(auth(tokens.bob))
          .expect(200);
        const byId = Object.fromEntries(res.body.contacts.map((c) => [c.uid, c]));
        assert.equal(byId.alice.online, true);
        assert.equal(byId.alice.lastSeen, null);
        assert.equal(byId.carol.online, false);
        assert.equal(byId.carol.lastSeen, 1234);
      } finally {
        socket.close();
      }
    });
  });

  describe('GET /api/conversations', () => {
    it('only the caller’s conversations, newest first, with unread count and peer watermarks', async () => {
      await send('alice', 'bob', 'ab1');
      await send('bob', 'alice', 'ab2');
      await send('bob', 'alice', 'ab3');
      await send('carol', 'alice', 'ca1');
      await send('bob', 'carol', 'bc1'); // not alice's
      await t.services.chat.markRead('bob', 'alice');

      const res = await request(t.server.app)
        .get('/api/conversations')
        .set(auth(tokens.alice))
        .expect(200);
      const { conversations } = res.body;
      assert.deepEqual(
        conversations.map((c) => c.id),
        ['alice_carol', 'alice_bob'],
      );
      const [ac, ab] = conversations;
      assert.equal(ac.peerId, 'carol');
      assert.equal(ac.unreadCount, 1);
      assert.equal(ac.lastMessage.text, 'ca1');
      assert.equal(ab.peerId, 'bob');
      assert.equal(ab.unreadCount, 2);
      assert.ok(ab.peerReadAt >= ab.lastMessage.createdAt);
      assert.equal(ab.peerDeliveredAt, ab.peerReadAt);
      assert.deepEqual(Object.keys(ab).sort(), [
        'id',
        'lastMessage',
        'peerDeliveredAt',
        'peerId',
        'peerReadAt',
        'unreadCount',
        'updatedAt',
      ]);
      assert.deepEqual(Object.keys(ab.lastMessage).sort(), [
        'authorId',
        'authorName',
        'clientId',
        'conversationId',
        'createdAt',
        'id',
        'text',
        'type',
      ]);
      assert.equal(ab.updatedAt, ab.lastMessage.createdAt);
    });

    it('empty list for a new user', async () => {
      const res = await request(t.server.app)
        .get('/api/conversations')
        .set(auth(tokens.carol))
        .expect(200);
      assert.deepEqual(res.body, { conversations: [] });
    });
  });

  describe('GET /api/conversations/:peerId/messages', () => {
    const get = (token, peer, query = '') =>
      request(t.server.app).get(`/api/conversations/${peer}/messages${query}`).set(auth(token));

    it('newest N ascending, before cursor, accurate hasMore', async () => {
      for (let i = 0; i < 5; i += 1)
        await send(i % 2 ? 'bob' : 'alice', i % 2 ? 'alice' : 'bob', `m${i}`);
      const p1 = (await get(tokens.alice, 'bob', '?limit=2').expect(200)).body;
      assert.deepEqual(
        p1.messages.map((m) => m.text),
        ['m3', 'm4'],
      );
      assert.equal(p1.hasMore, true);
      assert.equal(p1.peerReadAt, 0);
      assert.equal(p1.peerDeliveredAt, 0);
      assert.equal(p1.messages[0].conversationId, 'alice_bob');
      const p2 = (
        await get(tokens.alice, 'bob', `?limit=2&before=${p1.messages[0].createdAt}`).expect(200)
      ).body;
      assert.deepEqual(
        p2.messages.map((m) => m.text),
        ['m1', 'm2'],
      );
      assert.equal(p2.hasMore, true);
      const p3 = (
        await get(tokens.alice, 'bob', `?limit=2&before=${p2.messages[0].createdAt}`).expect(200)
      ).body;
      assert.deepEqual(
        p3.messages.map((m) => m.text),
        ['m0'],
      );
      assert.equal(p3.hasMore, false);
      // Default limit 50 returns everything; the peer sees the same conversation.
      const all = (await get(tokens.bob, 'alice').expect(200)).body;
      assert.equal(all.messages.length, 5);
      assert.equal(all.hasMore, false);
    });

    it('returns the newest messages, not the oldest, for long conversations', async () => {
      for (let i = 0; i < 60; i += 1) await send('alice', 'bob', `n${i}`);
      const { body } = await get(tokens.bob, 'alice').expect(200);
      assert.equal(body.messages.length, 50);
      assert.equal(body.messages[0].text, 'n10');
      assert.equal(body.messages[49].text, 'n59');
      assert.equal(body.hasMore, true);
    });

    it('peer watermarks are included', async () => {
      await send('alice', 'bob', 'x');
      await t.services.chat.markDelivered('bob', 'alice');
      const { body } = await get(tokens.alice, 'bob').expect(200);
      assert.ok(body.peerDeliveredAt > 0);
      assert.equal(body.peerReadAt, 0);
    });

    it('reads legacy history', async () => {
      await t.deps.db
        .collection('chats')
        .doc('alice_bob')
        .collection('messages')
        .doc('legacy')
        .set({
          message: 'from the old app',
          author: { uid: 'bob', name: 'Bob Smith', email: 'bob@example.com' },
          roomId: 'alice_bob',
          time: '10:00',
          status: 'read',
          timestamp: Timestamp.fromMillis(1_600_000_000_000),
        });
      const { body } = await get(tokens.alice, 'bob').expect(200);
      assert.deepEqual(body.messages, [
        {
          id: 'legacy',
          conversationId: 'alice_bob',
          authorId: 'bob',
          authorName: 'Bob Smith',
          text: 'from the old app',
          type: 'text',
          createdAt: 1_600_000_000_000,
          clientId: null,
        },
      ]);
    });

    it('Buddy conversation is addressable', async () => {
      const { body } = await get(tokens.alice, 'buddy-ai').expect(200);
      assert.deepEqual(body, { messages: [], hasMore: false, peerReadAt: 0, peerDeliveredAt: 0 });
    });

    it('validates limit and before', async () => {
      for (const q of [
        '?limit=0',
        '?limit=101',
        '?limit=abc',
        '?before=abc',
        '?before=-1',
        '?limit=1&limit=2',
      ]) {
        const res = await get(tokens.alice, 'bob', q).expect(400);
        assert.equal(res.body.error.code, 'bad_request', q);
      }
      await get(tokens.alice, 'bob', '?limit=1').expect(200);
      await get(tokens.alice, 'bob', '?limit=100').expect(200);
    });

    it('invalid peers: self → 400, unknown → 404', async () => {
      assert.equal((await get(tokens.alice, 'alice').expect(400)).body.error.code, 'bad_request');
      assert.equal((await get(tokens.alice, 'nobody').expect(404)).body.error.code, 'not_found');
      assert.equal((await get(tokens.alice, '__x__').expect(400)).body.error.code, 'bad_request');
    });

    it('history of a conversation with a deleted user stays readable', async () => {
      t.deps.auth.addUser({ uid: 'gone', name: 'Gone' });
      await send('gone', 'alice', 'last words');
      t.deps.auth.removeUser('gone');
      const { body } = await get(tokens.alice, 'gone').expect(200);
      assert.equal(body.messages.length, 1);
      // Carol never talked to "gone": still 404.
      await get(tokens.carol, 'gone').expect(404);
    });

    it('a user cannot read a conversation they are not part of', async () => {
      await send('alice', 'bob', 'private');
      // Carol can only address conversations by peer, so she only ever reaches carol_*.
      const viaBob = (await get(tokens.carol, 'bob').expect(200)).body;
      assert.deepEqual(viaBob.messages, []);
      const viaAlice = (await get(tokens.carol, 'alice').expect(200)).body;
      assert.deepEqual(viaAlice.messages, []);
      // Path tricks do not reach other conversations.
      await get(tokens.carol, 'alice_bob').expect(404);
      await get(tokens.carol, encodeURIComponent('alice/bob')).expect(400);
    });
  });
});

describe('REST rate limiting', () => {
  it('returns 429 rate_limited after the per-IP limit', async () => {
    const config = testConfig();
    const logger = createLogger({ level: 'silent' });
    const deps = createMockDeps({
      config,
      logger,
      limits: { http: { limit: 2, windowMs: 60_000 } },
    });
    const services = createServices(deps);
    const app = createApp({ ...deps, services });
    await request(app).get('/api/me').set(auth(tokens.alice)).expect(200);
    await request(app).get('/api/me').set(auth(tokens.alice)).expect(200);
    const res = await request(app).get('/api/me').set(auth(tokens.alice)).expect(429);
    assert.equal(res.body.error.code, 'rate_limited');
    await request(app).get('/health').expect(200); // health is not rate limited
    await services.close();
  });
});

describe('production app', () => {
  it('refuses static files / test routes outside mock mode', () => {
    const config = { ...testConfig(), isMock: false };
    const logger = createLogger({ level: 'silent' });
    const deps = createMockDeps({ config, logger });
    const services = createServices(deps);
    assert.throws(() => createApp({ ...deps, services }, { staticDir: '/tmp' }), /mock mode/);
    assert.throws(() => createApp({ ...deps, services }, { browserAuthDir: '/tmp' }), /mock mode/);
    assert.throws(
      () => createApp({ ...deps, services }, { testRoutes: { reset: async () => {} } }),
      /mock mode/,
    );
    const app = createApp({ ...deps, services });
    return request(app)
      .post('/__test__/reset')
      .expect(404)
      .then(() => services.close());
  });
});
