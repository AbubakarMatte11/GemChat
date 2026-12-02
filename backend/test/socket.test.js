'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestServer,
  tokens,
  emitAck,
  waitFor,
  record,
  sleep,
  eventually,
  mockToken,
} = require('./support/harness');
const { AppError } = require('../src/lib/errors');

describe('Socket.IO', () => {
  let t;
  before(async () => {
    t = await startTestServer();
  });
  after(async () => {
    await t.close();
  });
  /** sockets opened by the current test */
  let open = [];
  beforeEach(() => {
    t.deps.onReset();
    t.services.reset();
    open = [];
  });
  afterEach(async () => {
    for (const s of open) s.close();
    await t.services.aiService.idle();
    // Let disconnect handlers run before the next test resets state.
    await eventually(() => t.server.io.of('/').sockets.size === 0);
  });

  async function connect(token) {
    const s = await t.connect(token);
    open.push(s);
    return s;
  }

  const send = (socket, peerId, text, clientId = `c-${Math.random().toString(36).slice(2)}`) =>
    emitAck(socket, 'message:send', { peerId, text, clientId });

  describe('handshake', () => {
    it('rejects a missing token with "unauthorized"', async () => {
      await assert.rejects(t.connect(undefined), (err) => err.message === 'unauthorized');
    });
    it('rejects a bad token with "unauthorized"', async () => {
      await assert.rejects(t.connect('garbage'), (err) => err.message === 'unauthorized');
      await assert.rejects(t.connect(''), (err) => err.message === 'unauthorized');
      await assert.rejects(t.connect('mock:e30'), (err) => err.message === 'unauthorized'); // {}
    });
    it('reports verifier outages as retryable "unavailable", not "unauthorized"', async () => {
      const original = t.deps.auth.verifyIdToken;
      try {
        t.deps.auth.verifyIdToken = async () => {
          throw new AppError('unavailable', 'keys could not be fetched');
        };
        await assert.rejects(t.connect(tokens.alice), (err) => err.message === 'unavailable');
        t.deps.auth.verifyIdToken = async () => {
          throw new Error('network down');
        };
        await assert.rejects(t.connect(tokens.alice), (err) => err.message === 'unavailable');
        t.deps.auth.verifyIdToken = async () => {
          throw new AppError('unauthorized', 'expired');
        };
        await assert.rejects(t.connect(tokens.alice), (err) => err.message === 'unauthorized');
      } finally {
        t.deps.auth.verifyIdToken = original;
      }
    });
    it('accepts a valid token, joins user:{uid} and upserts the profile', async () => {
      await connect(tokens.alice);
      const [socket] = t.server.io.of('/').sockets.values();
      assert.ok(socket.rooms.has('user:alice'));
      await eventually(() => t.deps.db.dump('users/alice'));
      const profile = t.deps.db.dump('users/alice');
      assert.equal(profile.name, 'Alice Johnson');
      assert.equal(profile.email, 'alice@example.com');
    });
  });

  describe('message:send', () => {
    it('delivers message:new to both users and every tab of the sender; ack echoes clientId', async () => {
      const alice1 = await connect(tokens.alice);
      const alice2 = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const carol = await connect(tokens.carol);
      const carolEvents = record(carol, 'message:new');

      const got = Promise.all([
        waitFor(alice1, 'message:new'),
        waitFor(alice2, 'message:new'),
        waitFor(bob, 'message:new'),
      ]);
      const ack = await send(alice1, 'bob', '  hello bob  ', 'client-1');
      assert.equal(ack.ok, true);
      const { message } = ack.data;
      assert.equal(message.text, 'hello bob');
      assert.equal(message.clientId, 'client-1');
      assert.equal(message.authorId, 'alice');
      assert.equal(message.authorName, 'Alice Johnson');
      assert.equal(message.type, 'text');
      assert.equal(message.conversationId, 'alice_bob');
      assert.equal(typeof message.createdAt, 'number');
      for (const payload of await got) assert.deepEqual(payload, { message });
      await sleep(50);
      assert.equal(carolEvents.length, 0);

      const chat = t.deps.db.dump('chats/alice_bob');
      assert.deepEqual(chat.unread, { bob: 1 });
      assert.equal(chat.lastMessage.id, message.id);
    });

    it('takes the author from the token, never from the payload', async () => {
      const alice = await connect(tokens.alice);
      const ack = await emitAck(alice, 'message:send', {
        peerId: 'bob',
        text: 'hi',
        clientId: 'x',
        author: { uid: 'bob', name: 'Bob' },
        authorId: 'bob',
        authorName: 'Bob',
        roomId: 'bob_carol',
        conversationId: 'bob_carol',
        type: 'ai',
      });
      assert.equal(ack.ok, true);
      assert.equal(ack.data.message.authorId, 'alice');
      assert.equal(ack.data.message.authorName, 'Alice Johnson');
      assert.equal(ack.data.message.conversationId, 'alice_bob');
      assert.equal(ack.data.message.type, 'text');
      assert.equal(t.deps.db.count('chats/bob_carol'), 0);
    });

    it('validates payloads → bad_request / not_found', async () => {
      const alice = await connect(tokens.alice);
      const cases = [
        [{ peerId: 'bob', text: '', clientId: 'c' }, 'bad_request'],
        [{ peerId: 'bob', text: '   \n\t ', clientId: 'c' }, 'bad_request'],
        [{ peerId: 'bob', text: 'x'.repeat(4001), clientId: 'c' }, 'bad_request'],
        [{ peerId: 'bob', text: 42, clientId: 'c' }, 'bad_request'],
        [{ peerId: 'alice', text: 'me', clientId: 'c' }, 'bad_request'],
        [{ peerId: 'bob', text: 'hi' }, 'bad_request'],
        [{ peerId: 'bob', text: 'hi', clientId: 'x'.repeat(65) }, 'bad_request'],
        [{ peerId: 'bob', text: 'hi', clientId: 7 }, 'bad_request'],
        [{ peerId: '', text: 'hi', clientId: 'c' }, 'bad_request'],
        [{ peerId: ['bob'], text: 'hi', clientId: 'c' }, 'bad_request'],
        [{ text: 'hi', clientId: 'c' }, 'bad_request'],
        ['not an object', 'bad_request'],
        [null, 'bad_request'],
        [{ peerId: 'nobody', text: 'hi', clientId: 'c' }, 'not_found'],
      ];
      for (const [payload, code] of cases) {
        const ack = await emitAck(alice, 'message:send', payload);
        assert.equal(ack.ok, false, JSON.stringify(payload));
        assert.equal(ack.error.code, code, JSON.stringify(payload));
        assert.equal(typeof ack.error.message, 'string');
      }
      const ok = await send(alice, 'bob', 'x'.repeat(4000));
      assert.equal(ok.ok, true);
      assert.equal(t.deps.db.count('chats/alice_bob/messages/'), 1);
    });

    it('a retry with the same clientId returns the stored message without side effects', async () => {
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const bobNew = record(bob, 'message:new');
      const aliceNew = record(alice, 'message:new');
      const first = await send(alice, 'bob', 'only once', 'retry-1');
      assert.equal(first.ok, true);
      await eventually(() => bobNew.length === 1);
      const unreadBefore = t.deps.db.dump('chats/alice_bob').unread;
      const lastBefore = t.deps.db.dump('chats/alice_bob').lastMessage;

      const retry = await send(alice, 'bob', 'only once', 'retry-1');
      assert.equal(retry.ok, true);
      assert.deepEqual(retry.data.message, first.data.message);
      await sleep(80);
      assert.equal(bobNew.length, 1);
      assert.equal(aliceNew.length, 1);
      assert.deepEqual(t.deps.db.dump('chats/alice_bob').unread, unreadBefore);
      assert.deepEqual(t.deps.db.dump('chats/alice_bob').lastMessage, lastBefore);
      assert.equal(t.deps.db.count('chats/alice_bob/messages/'), 1);

      // A new clientId is a new message.
      const other = await send(alice, 'bob', 'only once', 'retry-2');
      assert.notEqual(other.data.message.id, first.data.message.id);
    });

    it('a retried @buddy / Buddy message does not trigger Buddy again', async () => {
      const alice = await connect(tokens.alice);
      const receipts = record(alice, 'receipt:update');
      const reply = waitFor(alice, 'message:new', (p) => p.message.authorId === 'buddy-ai');
      const first = await send(alice, 'buddy-ai', 'question', 'b-1');
      await reply;
      await t.services.aiService.idle();
      await eventually(() => receipts.length === 1);
      const typing = record(alice, 'typing');
      const retry = await send(alice, 'buddy-ai', 'question', 'b-1');
      assert.deepEqual(retry.data.message, first.data.message);

      const reply2 = waitFor(alice, 'message:new', (p) => p.message.authorId === 'buddy-ai');
      await send(alice, 'bob', '@buddy hi', 'b-2');
      await reply2;
      await send(alice, 'bob', '@buddy hi', 'b-2');
      await t.services.aiService.idle();
      await sleep(50);
      assert.equal(t.deps.fakeAi.requests.length, 2);
      assert.equal(receipts.length, 1);
      assert.ok(!typing.some((p) => p.conversationId === 'alice_buddy-ai'));
      assert.equal(t.deps.db.count('chats/alice_buddy-ai/messages/'), 2);
      assert.equal(t.deps.db.count('chats/alice_bob/messages/'), 2);
    });

    it('concurrent sends with the same clientId store exactly one message', async () => {
      const tab1 = await connect(tokens.alice);
      const tab2 = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const bobNew = record(bob, 'message:new');
      const payload = { peerId: 'bob', text: 'race', clientId: 'same-id' };
      const acks = await Promise.all([
        emitAck(tab1, 'message:send', payload),
        emitAck(tab2, 'message:send', payload),
        emitAck(tab1, 'message:send', payload),
      ]);
      for (const ack of acks) {
        assert.equal(ack.ok, true);
        assert.deepEqual(ack.data.message, acks[0].data.message);
      }
      await sleep(80);
      assert.equal(bobNew.length, 1);
      assert.equal(t.deps.db.count('chats/alice_bob/messages/'), 1);
      assert.deepEqual(t.deps.db.dump('chats/alice_bob').unread, { bob: 1 });
    });

    it('the same clientId from two different users is two messages', async () => {
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const a = await send(alice, 'bob', 'hi', 'shared');
      const b = await send(bob, 'alice', 'hi', 'shared');
      assert.notEqual(a.data.message.id, b.data.message.id);
      assert.equal(b.data.message.authorId, 'bob');
      assert.equal(t.deps.db.count('chats/alice_bob/messages/'), 2);
    });

    it('rate limits to 30 messages per 10 s per user (across tabs) → rate_limited', async () => {
      await t.close();
      t = await startTestServer({ limits: { send: undefined } });
      const a1 = await connect(tokens.alice);
      const a2 = await connect(tokens.alice);
      const results = [];
      for (let i = 0; i < 30; i += 1) results.push(await send(i % 2 ? a1 : a2, 'bob', `m${i}`));
      assert.ok(results.every((r) => r.ok));
      const limited = await send(a1, 'bob', 'one too many');
      assert.deepEqual(limited.error.code, 'rate_limited');
      const other = await connect(tokens.bob);
      assert.equal((await send(other, 'alice', 'bob is fine')).ok, true);
    });
  });

  describe('receipts', () => {
    it('conversation:read resets unread and emits receipt:update to both', async () => {
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      await send(alice, 'bob', 'one');
      await send(alice, 'bob', 'two');
      assert.equal(t.deps.db.dump('chats/alice_bob').unread.bob, 2);

      const seen = Promise.all([
        waitFor(alice, 'receipt:update', (p) => p.type === 'read'),
        waitFor(bob, 'receipt:update', (p) => p.type === 'read'),
      ]);
      const ack = await emitAck(bob, 'conversation:read', { peerId: 'alice' });
      assert.equal(ack.ok, true);
      assert.equal(typeof ack.data.at, 'number');
      for (const p of await seen) {
        assert.deepEqual(p, {
          conversationId: 'alice_bob',
          userId: 'bob',
          type: 'read',
          at: ack.data.at,
        });
      }
      const chat = t.deps.db.dump('chats/alice_bob');
      assert.equal(chat.unread.bob, 0);
      assert.equal(chat.readAt.bob, ack.data.at);
      assert.ok(chat.readAt.bob >= chat.lastMessage.createdAt);
    });

    it('conversation:delivered moves only the delivery watermark', async () => {
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      await send(alice, 'bob', 'one');
      const seen = waitFor(alice, 'receipt:update', (p) => p.type === 'delivered');
      const ack = await emitAck(bob, 'conversation:delivered', { peerId: 'alice' });
      assert.equal(ack.ok, true);
      assert.deepEqual(await seen, {
        conversationId: 'alice_bob',
        userId: 'bob',
        type: 'delivered',
        at: ack.data.at,
      });
      const chat = t.deps.db.dump('chats/alice_bob');
      assert.equal(chat.deliveredAt.bob, ack.data.at);
      assert.equal(chat.unread.bob, 1);
      assert.equal(chat.readAt, undefined);
    });

    it('receipt events validate the peer', async () => {
      const bob = await connect(tokens.bob);
      assert.equal(
        (await emitAck(bob, 'conversation:read', { peerId: 'bob' })).error.code,
        'bad_request',
      );
      assert.equal((await emitAck(bob, 'conversation:read', {})).error.code, 'bad_request');
      assert.equal(
        (await emitAck(bob, 'conversation:delivered', { peerId: 'ghost' })).error.code,
        'not_found',
      );
    });

    it('marks pending messages delivered when the recipient connects', async () => {
      const alice = await connect(tokens.alice);
      const carol = await connect(tokens.carol);
      await send(alice, 'bob', 'while you were away');
      await send(carol, 'bob', 'me too');
      await send(alice, 'carol', 'not for bob');
      const receipts = record(alice, 'receipt:update');
      const carolReceipts = record(carol, 'receipt:update');
      await connect(tokens.bob);
      await eventually(() => receipts.length === 1 && carolReceipts.length === 1);
      assert.equal(carolReceipts[0].conversationId, 'bob_carol');
      assert.equal(receipts[0].conversationId, 'alice_bob');
      assert.equal(receipts[0].userId, 'bob');
      assert.equal(receipts[0].type, 'delivered');
      const ab = t.deps.db.dump('chats/alice_bob');
      const bc = t.deps.db.dump('chats/bob_carol');
      assert.ok(ab.deliveredAt.bob >= ab.lastMessage.createdAt);
      assert.ok(bc.deliveredAt.bob >= bc.lastMessage.createdAt);
      assert.equal(t.deps.db.dump('chats/alice_carol').deliveredAt, undefined);

      // Reconnecting with nothing new pending emits nothing more.
      await sleep(30);
      const count = receipts.length;
      await connect(tokens.bob);
      await sleep(80);
      assert.equal(receipts.length, count);
    });
  });

  describe('typing', () => {
    it('is forwarded only to the peer', async () => {
      const alice = await connect(tokens.alice);
      const alice2 = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const carol = await connect(tokens.carol);
      const aliceTyping = record(alice2, 'typing');
      const carolTyping = record(carol, 'typing');
      const got = waitFor(bob, 'typing');
      alice.emit('typing', { peerId: 'bob', isTyping: true });
      assert.deepEqual(await got, { conversationId: 'alice_bob', userId: 'alice', isTyping: true });
      alice.emit('typing', { peerId: 'bob', isTyping: 'yes' }); // ignored
      alice.emit('typing', { peerId: 'alice', isTyping: true }); // ignored
      alice.emit('typing', { peerId: 'buddy-ai', isTyping: true }); // ignored
      alice.emit('typing', null); // ignored
      await sleep(80);
      assert.equal(aliceTyping.length, 0);
      assert.equal(carolTyping.length, 0);
    });

    it('a disconnecting typist stops typing for the peer', async () => {
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const started = waitFor(bob, 'typing', (p) => p.isTyping);
      alice.emit('typing', { peerId: 'bob', isTyping: true });
      await started;
      const stopped = waitFor(bob, 'typing', (p) => !p.isTyping);
      alice.close();
      assert.deepEqual(await stopped, {
        conversationId: 'alice_bob',
        userId: 'alice',
        isTyping: false,
      });
    });
  });

  describe('presence', () => {
    it('stays online until the last tab disconnects, then writes lastSeen', async () => {
      const bob = await connect(tokens.bob);
      const updates = record(bob, 'presence:update');
      const a1 = await connect(tokens.alice);
      await eventually(() => updates.length === 1);
      assert.deepEqual(updates[0], { userId: 'alice', online: true, lastSeen: null });
      const a2 = await connect(tokens.alice);
      await sleep(50);
      assert.equal(updates.length, 1); // second tab: no new event
      a1.close();
      await sleep(80);
      assert.equal(updates.length, 1); // still online through tab 2
      assert.equal(t.services.presence.isOnline('alice'), true);
      a2.close();
      await eventually(() => updates.length === 2);
      assert.equal(updates[1].userId, 'alice');
      assert.equal(updates[1].online, false);
      assert.equal(typeof updates[1].lastSeen, 'number');
      assert.equal(t.services.presence.isOnline('alice'), false);
      await eventually(() => t.deps.db.dump('users/alice')?.lastSeen === updates[1].lastSeen);
    });
  });

  describe('Buddy', () => {
    it('always replies in the Buddy conversation, with typing and watermarks', async () => {
      const alice = await connect(tokens.alice);
      const alice2 = await connect(tokens.alice);
      const typing = record(alice, 'typing');
      const receipts = record(alice, 'receipt:update');
      const reply = waitFor(alice, 'message:new', (p) => p.message.authorId === 'buddy-ai');
      const reply2 = waitFor(alice2, 'message:new', (p) => p.message.authorId === 'buddy-ai');
      const ack = await send(alice, 'buddy-ai', 'what is the capital of France?');
      assert.equal(ack.ok, true);
      const { message } = await reply;
      await reply2;
      assert.equal(message.type, 'ai');
      assert.equal(message.authorName, 'Buddy');
      assert.equal(message.conversationId, 'alice_buddy-ai');
      assert.equal(message.text, 'Buddy (mock) reply: what is the capital of France?');
      assert.equal(message.clientId, null);
      assert.deepEqual(typing, [
        { conversationId: 'alice_buddy-ai', userId: 'buddy-ai', isTyping: true },
        { conversationId: 'alice_buddy-ai', userId: 'buddy-ai', isTyping: false },
      ]);
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].userId, 'buddy-ai');
      assert.equal(receipts[0].type, 'read');
      assert.ok(receipts[0].at >= ack.data.message.createdAt);

      const chat = t.deps.db.dump('chats/alice_buddy-ai');
      assert.deepEqual(chat.participants, ['alice', 'buddy-ai']);
      assert.equal(chat.readAt['buddy-ai'], receipts[0].at);
      assert.equal(chat.deliveredAt['buddy-ai'], receipts[0].at);
      assert.deepEqual(chat.unread, { alice: 1 });
      assert.equal(chat.lastMessage.authorId, 'buddy-ai');

      const stored = t.deps.db.dump(`chats/alice_buddy-ai/messages/${message.id}`);
      assert.equal(stored.authorId, 'buddy-ai');
      assert.equal(stored.type, 'ai');
    });

    it('@buddy in a human chat replies to both participants', async () => {
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const bobTyping = record(bob, 'typing');
      await send(bob, 'alice', 'hi alice');
      const replies = Promise.all([
        waitFor(alice, 'message:new', (p) => p.message.authorId === 'buddy-ai'),
        waitFor(bob, 'message:new', (p) => p.message.authorId === 'buddy-ai'),
      ]);
      await send(alice, 'bob', '@Buddy recommend a movie');
      const [a, b] = await replies;
      assert.deepEqual(a, b);
      assert.equal(a.message.text, 'Buddy (mock) reply: recommend a movie');
      assert.equal(a.message.conversationId, 'alice_bob');
      assert.ok(bobTyping.some((p) => p.userId === 'buddy-ai' && p.isTyping));
      // bob→alice (alice 1), alice→bob (bob 1), Buddy reply counts for both humans.
      assert.deepEqual(t.deps.db.dump('chats/alice_bob').unread, { alice: 2, bob: 2 });
      // Context: both humans, name-prefixed, prompt without "@buddy".
      const req = t.deps.fakeAi.requests.at(-1);
      assert.deepEqual(req.contents, [
        {
          role: 'user',
          parts: [{ text: 'Bob Smith: hi alice' }, { text: 'Alice Johnson: recommend a movie' }],
        },
      ]);
    });

    it('does not reply unless the message starts with @buddy', async () => {
      const alice = await connect(tokens.alice);
      const typing = record(alice, 'typing');
      const msgs = record(alice, 'message:new');
      await send(alice, 'bob', 'hey @buddy what do you think?');
      await send(alice, 'bob', '@buddyfriend hi');
      await sleep(150);
      assert.equal(t.deps.fakeAi.requests.length, 0);
      assert.equal(typing.length, 0);
      assert.equal(msgs.length, 2);
    });

    it('a bare @buddy gets an info notice and no AI call', async () => {
      const alice = await connect(tokens.alice);
      const notice = waitFor(alice, 'notice');
      await send(alice, 'bob', '@buddy');
      const n = await notice;
      assert.equal(n.level, 'info');
      assert.equal(n.conversationId, 'alice_bob');
      assert.equal(t.deps.fakeAi.requests.length, 0);
    });

    it('AI failure sends a notice to the requester only and stores nothing', async () => {
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const bobNotices = record(bob, 'notice');
      const typingOff = waitFor(bob, 'typing', (p) => p.userId === 'buddy-ai' && !p.isTyping);
      const notice = waitFor(alice, 'notice');
      await send(alice, 'bob', '@buddy please fail now');
      const n = await notice;
      assert.equal(n.level, 'error');
      assert.equal(n.conversationId, 'alice_bob');
      assert.equal(typeof n.text, 'string');
      await typingOff;
      await sleep(50);
      assert.equal(bobNotices.length, 0);
      assert.equal(t.deps.db.count('chats/alice_bob/messages/'), 1);
      assert.equal(t.deps.db.dump('chats/alice_bob').lastMessage.authorId, 'alice');
    });

    it('AI timeout (20 s budget) produces an error notice', async () => {
      await t.close();
      t = await startTestServer({ aiDelayMs: 5_000, limits: { aiTimeoutMs: 100 } });
      const alice = await connect(tokens.alice);
      const notice = waitFor(alice, 'notice');
      await send(alice, 'buddy-ai', 'slow question');
      const n = await notice;
      assert.equal(n.level, 'error');
      assert.match(n.text, /too long/);
      assert.equal(t.deps.db.count('chats/alice_buddy-ai/messages/'), 1);
    });

    it('rate limits Buddy to 10 requests per minute per user → notice', async () => {
      await t.close();
      t = await startTestServer({ aiDelayMs: 1 });
      const alice = await connect(tokens.alice);
      const notices = record(alice, 'notice');
      for (let i = 0; i < 10; i += 1) {
        const reply = waitFor(alice, 'message:new', (p) => p.message.authorId === 'buddy-ai');
        await send(alice, 'buddy-ai', `q${i}`);
        await reply;
      }
      assert.equal(notices.length, 0);
      const notice = waitFor(alice, 'notice');
      await send(alice, 'buddy-ai', 'q10');
      const n = await notice;
      assert.equal(n.level, 'error');
      assert.match(n.text, /too quickly/);
      assert.equal(t.deps.fakeAi.requests.length, 10);
      // Another user is unaffected.
      const bob = await connect(tokens.bob);
      const bobReply = waitFor(bob, 'message:new', (p) => p.message.authorId === 'buddy-ai');
      await send(bob, 'buddy-ai', 'hello');
      await bobReply;
    });

    it('sends the last 20 messages as context with roles and name prefixes', async () => {
      const alice = await connect(tokens.alice);
      for (let i = 0; i < 12; i += 1) {
        const reply = waitFor(alice, 'message:new', (p) => p.message.authorId === 'buddy-ai');
        if (i === 10) {
          // Rate limit is 10/min; give this test some headroom.
          t.services.aiService.reset();
        }
        await send(alice, 'buddy-ai', `question ${i}`);
        await reply;
      }
      const req = t.deps.fakeAi.requests.at(-1);
      assert.match(req.systemInstruction, /Buddy/);
      // 24 messages exist; the last 20 = q2's reply .. q11. A leading model turn is dropped.
      const flat = req.contents.flatMap((c) => c.parts.map((p) => `${c.role}|${p.text}`));
      assert.equal(flat.length, 19);
      assert.equal(flat[0], 'user|Alice Johnson: question 2');
      assert.equal(flat[1], 'model|Buddy (mock) reply: question 2');
      assert.equal(flat.at(-1), 'user|Alice Johnson: question 11');
      for (let i = 1; i < req.contents.length; i += 1) {
        assert.notEqual(req.contents[i].role, req.contents[i - 1].role);
      }
    });

    it('uses a custom name from the token in context', async () => {
      const dave = await connect(mockToken({ uid: 'dave', name: 'Dave', email: 'd@x.com' }));
      const reply = waitFor(dave, 'message:new', (p) => p.message.authorId === 'buddy-ai');
      await send(dave, 'buddy-ai', 'hi');
      await reply;
      assert.deepEqual(t.deps.fakeAi.requests.at(-1).contents, [
        { role: 'user', parts: [{ text: 'Dave: hi' }] },
      ]);
    });
  });

  describe('events rate limit', () => {
    it('read/delivered/typing share a per-user budget → rate_limited', async () => {
      await t.close();
      t = await startTestServer({ limits: { events: { limit: 3, windowMs: 10_000 } } });
      const bob = await connect(tokens.bob);
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await emitAck(bob, 'conversation:delivered', { peerId: 'alice' })).ok, true);
      }
      const res = await emitAck(bob, 'conversation:read', { peerId: 'alice' });
      assert.equal(res.error.code, 'rate_limited');
    });
  });

  describe('token expiry', () => {
    it('disconnects the socket when the ID token expires (io server disconnect)', async () => {
      const exp = Math.floor(Date.now() / 1000) + 2;
      const socket = await connect(mockToken({ uid: 'alice', name: 'Alice', exp }));
      const reason = await new Promise((resolve) => socket.once('disconnect', resolve));
      assert.equal(reason, 'io server disconnect');
      assert.ok(Date.now() >= (exp - 1) * 1000);
    });

    it('rejects an already expired token as unauthorized', async () => {
      const exp = Math.floor(Date.now() / 1000) - 10;
      await assert.rejects(
        t.connect(mockToken({ uid: 'alice', exp })),
        (err) => err.message === 'unauthorized',
      );
    });
  });

  describe('deleted peers', () => {
    it('read/delivered/history still work for an existing conversation; sending does not', async () => {
      t.deps.auth.addUser({ uid: 'dora', name: 'Dora' });
      const dora = await connect(mockToken({ uid: 'dora', name: 'Dora' }));
      await send(dora, 'alice', 'bye forever');
      dora.close();
      t.deps.auth.removeUser('dora');
      t.services.users.reset();

      const alice = await connect(tokens.alice);
      const read = await emitAck(alice, 'conversation:read', { peerId: 'dora' });
      assert.equal(read.ok, true);
      assert.equal(t.deps.db.dump('chats/alice_dora').unread.alice, 0);
      assert.equal((await emitAck(alice, 'conversation:delivered', { peerId: 'dora' })).ok, true);
      const history = await t.services.chat.getMessages('alice', 'dora', {});
      assert.equal(history.messages.length, 1);
      const sent = await send(alice, 'dora', 'hello?');
      assert.equal(sent.error.code, 'not_found');
      // No conversation at all with an unknown user: still 404.
      const none = await emitAck(alice, 'conversation:read', { peerId: 'never-existed' });
      assert.equal(none.error.code, 'not_found');
    });
  });

  describe('typing limiter', () => {
    it('typing has its own budget and does not consume read/delivered', async () => {
      await t.close();
      t = await startTestServer({
        limits: { typing: { limit: 2, windowMs: 10_000 }, events: { limit: 2, windowMs: 10_000 } },
      });
      const alice = await connect(tokens.alice);
      const bob = await connect(tokens.bob);
      const got = record(bob, 'typing');
      for (let i = 0; i < 5; i += 1) alice.emit('typing', { peerId: 'bob', isTyping: i % 2 === 0 });
      await sleep(100);
      assert.equal(got.length, 2);
      assert.equal((await emitAck(alice, 'conversation:read', { peerId: 'bob' })).ok, true);
      assert.equal((await emitAck(alice, 'conversation:read', { peerId: 'bob' })).ok, true);
      const third = await emitAck(alice, 'conversation:read', { peerId: 'bob' });
      assert.equal(third.error.code, 'rate_limited');
    });
  });

  describe('Buddy empty replies', () => {
    it('an empty/whitespace AI reply becomes an error notice, nothing is stored', async () => {
      await t.close();
      t = await startTestServer({ ai: { generate: async () => '   \n ' } });
      const alice = await connect(tokens.alice);
      const notice = waitFor(alice, 'notice');
      await send(alice, 'buddy-ai', 'hello');
      const n = await notice;
      assert.equal(n.level, 'error');
      await t.services.aiService.idle();
      assert.equal(t.deps.db.count('chats/alice_buddy-ai/messages/'), 1);
      assert.equal(t.deps.db.dump('chats/alice_buddy-ai').lastMessage.authorId, 'alice');
    });
  });
});
