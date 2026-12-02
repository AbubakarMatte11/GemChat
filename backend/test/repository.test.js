'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { createFakeFirestore, FieldValue, Timestamp } = require('../src/testing/fake-firestore');
const {
  createConversationRepository,
  clientMessageId,
} = require('../src/services/conversationRepository');
const { createClock } = require('../src/lib/clock');

const P = ['alice', 'bob'];
const ID = 'alice_bob';

describe('conversation repository', () => {
  let db;
  let repo;
  beforeEach(() => {
    db = createFakeFirestore();
    repo = createConversationRepository({ db, FieldValue, Timestamp, clock: createClock() });
  });

  const send = (authorId, text, participants = P, id = ID) =>
    save(authorId, text, participants, id).then((r) => r.message);

  const save = (authorId, text, participants = P, id = ID, clientId) =>
    repo.saveMessage({
      conversationId: id,
      participants,
      authorId,
      authorName: authorId,
      text,
      type: authorId === 'buddy-ai' ? 'ai' : 'text',
      clientId: clientId !== undefined ? clientId : authorId === 'buddy-ai' ? null : `c-${text}`,
    });

  it('saveMessage stores the message and updates summary + unread atomically', async () => {
    const m1 = await send('alice', 'one');
    const m2 = await send('alice', 'two');
    assert.ok(m2.createdAt > m1.createdAt);
    assert.equal(m1.clientId, 'c-one');
    const chat = db.dump(`chats/${ID}`);
    assert.deepEqual(chat.participants, P);
    assert.deepEqual(chat.unread, { bob: 2 });
    assert.equal(chat.updatedAt, m2.createdAt);
    assert.equal(chat.lastMessage.id, m2.id);
    assert.equal(chat.lastMessage.text, 'two');
    const stored = db.dump(`chats/${ID}/messages/${m1.id}`);
    assert.equal(stored.authorId, 'alice');
    assert.ok(stored.timestamp instanceof Timestamp);
    assert.equal(stored.timestamp.toMillis(), m1.createdAt);
  });

  it('is idempotent per (author, clientId) with deterministic, author-scoped ids', async () => {
    const first = await save('alice', 'hello', P, ID, 'same');
    assert.equal(first.created, true);
    assert.equal(first.message.id, clientMessageId('alice', 'same'));
    assert.match(first.message.id, /^[0-9a-f]{64}$/);
    const retry = await save('alice', 'hello (edited by a buggy client)', P, ID, 'same');
    assert.equal(retry.created, false);
    assert.deepEqual(retry.message, first.message);
    const chat = db.dump(`chats/${ID}`);
    assert.deepEqual(chat.unread, { bob: 1 });
    assert.equal(chat.updatedAt, first.message.createdAt);
    // Same clientId from another author is a different message.
    const bobs = await save('bob', 'hi', P, ID, 'same');
    assert.equal(bobs.created, true);
    assert.notEqual(bobs.message.id, first.message.id);
    assert.equal(db.count(`chats/${ID}/messages/`), 2);
  });

  it('concurrent duplicates store exactly one message', async () => {
    const results = await Promise.all([
      save('alice', 'x', P, ID, 'dup'),
      save('alice', 'x', P, ID, 'dup'),
      save('alice', 'x', P, ID, 'dup'),
    ]);
    assert.equal(results.filter((r) => r.created).length, 1);
    for (const r of results) assert.deepEqual(r.message, results[0].message);
    assert.equal(db.count(`chats/${ID}/messages/`), 1);
    assert.deepEqual(db.dump(`chats/${ID}`).unread, { bob: 1 });
  });

  it('the summary only moves forward (an older send does not replace a newer lastMessage)', async () => {
    const future = Date.now() + 60_000;
    await db
      .collection('chats')
      .doc(ID)
      .set({
        participants: P,
        updatedAt: future,
        lastMessage: {
          id: 'newer',
          authorId: 'bob',
          authorName: 'bob',
          text: 'newer',
          type: 'text',
          clientId: null,
          createdAt: future,
        },
        unread: { bob: 3 },
      });
    const { message, created } = await save('alice', 'older', P, ID, 'late-commit');
    assert.equal(created, true);
    assert.ok(message.createdAt < future);
    const chat = db.dump(`chats/${ID}`);
    assert.equal(chat.lastMessage.id, 'newer');
    assert.equal(chat.updatedAt, future);
    assert.equal(chat.unread.bob, 4); // still counted
    assert.equal(db.count(`chats/${ID}/messages/`), 1);
  });

  it('concurrent different sends: unread counts all of them and lastMessage is the newest', async () => {
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) => save(i % 2 ? 'bob' : 'alice', `p${i}`)),
    );
    const newest = results.map((r) => r.message).sort((a, b) => b.createdAt - a.createdAt)[0];
    const chat = db.dump(`chats/${ID}`);
    assert.equal(chat.lastMessage.id, newest.id);
    assert.equal(chat.updatedAt, newest.createdAt);
    assert.deepEqual(chat.unread, { alice: 2, bob: 2 });
    assert.equal(db.count(`chats/${ID}/messages/`), 4);
    assert.ok(db.transactionRetries > 0, 'contention was exercised');
  });

  it('messages without a clientId (Buddy) get auto ids', async () => {
    const a = await send('buddy-ai', 'r', P);
    const b = await send('buddy-ai', 'r', P);
    assert.notEqual(a.id, b.id);
  });

  it('Buddy never gets unread counters; AI replies count for every human', async () => {
    await send('alice', 'q', ['alice', 'buddy-ai'], 'alice_buddy-ai');
    await send('buddy-ai', 'a', ['alice', 'buddy-ai'], 'alice_buddy-ai');
    assert.deepEqual(db.dump('chats/alice_buddy-ai').unread, { alice: 1 });
    await send('buddy-ai', 'a', P);
    assert.deepEqual(db.dump(`chats/${ID}`).unread, { alice: 1, bob: 1 });
  });

  it('listMessages returns the newest page ascending with accurate hasMore and before cursor', async () => {
    const all = [];
    for (let i = 0; i < 7; i += 1) all.push(await send(i % 2 ? 'bob' : 'alice', `m${i}`));
    const p1 = await repo.listMessages(ID, { limit: 3 });
    assert.deepEqual(
      p1.messages.map((m) => m.text),
      ['m4', 'm5', 'm6'],
    );
    assert.equal(p1.hasMore, true);
    const p2 = await repo.listMessages(ID, { before: p1.messages[0].createdAt, limit: 3 });
    assert.deepEqual(
      p2.messages.map((m) => m.text),
      ['m1', 'm2', 'm3'],
    );
    assert.equal(p2.hasMore, true);
    const p3 = await repo.listMessages(ID, { before: p2.messages[0].createdAt, limit: 3 });
    assert.deepEqual(
      p3.messages.map((m) => m.text),
      ['m0'],
    );
    assert.equal(p3.hasMore, false);
    const exact = await repo.listMessages(ID, { limit: 7 });
    assert.equal(exact.messages.length, 7);
    assert.equal(exact.hasMore, false);
  });

  it('reads legacy messages (no chats doc) mixed with new ones', async () => {
    const msgs = db.collection('chats').doc(ID).collection('messages');
    await msgs.doc('legacy1').set({
      message: 'hi from 2024',
      author: { uid: 'bob', name: 'Bob Smith', email: 'bob@example.com' },
      roomId: ID,
      time: '9:00',
      status: 'read',
      timestamp: new Date(1_000),
    });
    await msgs.doc('legacy2').set({
      message: 'buddy says',
      author: 'Buddy AI',
      roomId: ID,
      time: '9:01',
      status: 'sent',
      timestamp: new Date(2_000),
    });
    assert.equal(await repo.getConversation(ID, P), null);
    const page = await repo.listMessages(ID, { limit: 50 });
    assert.deepEqual(
      page.messages.map((m) => [m.id, m.authorId, m.type, m.text]),
      [
        ['legacy1', 'bob', 'text', 'hi from 2024'],
        ['legacy2', 'buddy-ai', 'ai', 'buddy says'],
      ],
    );
    await send('alice', 'new');
    const after = await repo.listMessages(ID, { limit: 50 });
    assert.deepEqual(
      after.messages.map((m) => m.text),
      ['hi from 2024', 'buddy says', 'new'],
    );
  });

  it('setWatermarks(read) resets unread and sets read + delivered watermarks', async () => {
    const m = await send('alice', 'hi');
    const at = await repo.setWatermarks(ID, P, 'bob', { read: true });
    assert.ok(at >= m.createdAt);
    const chat = db.dump(`chats/${ID}`);
    assert.equal(chat.unread.bob, 0);
    assert.equal(chat.readAt.bob, at);
    assert.equal(chat.deliveredAt.bob, at);
    const at2 = await repo.setWatermarks(ID, P, 'alice', { read: false });
    const chat2 = db.dump(`chats/${ID}`);
    assert.equal(chat2.deliveredAt.alice, at2);
    assert.equal(chat2.readAt.alice, undefined);
    assert.equal(chat2.unread.bob, 0);
  });

  it('setWatermarks on a legacy conversation backfills the chats doc from the newest message', async () => {
    await db
      .collection('chats')
      .doc(ID)
      .collection('messages')
      .doc('old')
      .set({
        message: 'legacy',
        author: { uid: 'alice', name: 'Alice', email: 'a@x' },
        timestamp: new Date(5_000),
      });
    const at = await repo.setWatermarks(ID, P, 'bob', { read: true });
    const chat = db.dump(`chats/${ID}`);
    assert.deepEqual(chat.participants, P);
    assert.equal(chat.lastMessage.id, 'old');
    assert.equal(chat.lastMessage.text, 'legacy');
    assert.equal(chat.updatedAt, 5_000);
    assert.equal(chat.readAt.bob, at);
    const listed = await repo.listConversations('alice');
    assert.equal(listed.length, 1);
  });

  it('setWatermarks writes nothing for an empty conversation', async () => {
    await repo.setWatermarks(ID, P, 'bob', { read: true });
    assert.equal(db.count('chats'), 0);
  });

  it('rejects a conversation whose stored participants differ (id collision guard)', async () => {
    await db
      .collection('chats')
      .doc('a_b_c')
      .set({ participants: ['a_b', 'c'] });
    await assert.rejects(
      repo.saveMessage({
        conversationId: 'a_b_c',
        participants: ['a', 'b_c'],
        authorId: 'a',
        authorName: 'a',
        text: 'x',
        type: 'text',
        clientId: 'c',
      }),
      (err) => err.code === 'forbidden',
    );
  });

  it('listConversations returns only the user’s conversations, newest first', async () => {
    await send('alice', 'x');
    await send('carol', 'y', ['alice', 'carol'], 'alice_carol');
    await send('bob', 'z', ['bob', 'carol'], 'bob_carol');
    const rows = await repo.listConversations('alice');
    assert.deepEqual(
      rows.map((r) => r.id),
      ['alice_carol', 'alice_bob'],
    );
    const conv = repo.toConversation('alice', rows[0].id, rows[0].data);
    assert.equal(conv.peerId, 'carol');
    assert.equal(conv.unreadCount, 1);
    assert.equal(conv.peerReadAt, 0);
    assert.equal(conv.lastMessage.conversationId, 'alice_carol');
  });
});
