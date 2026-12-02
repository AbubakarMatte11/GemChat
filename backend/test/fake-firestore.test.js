'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createFakeFirestore, FieldValue, Timestamp } = require('../src/testing/fake-firestore');

describe('fake firestore (semantics the repository relies on)', () => {
  it('set merge deep-merges maps and applies increments', async () => {
    const db = createFakeFirestore();
    const ref = db.collection('chats').doc('a_b');
    await ref.set({ participants: ['a', 'b'], unread: { a: 2 }, readAt: { a: 1 } });
    await ref.set(
      { unread: { b: FieldValue.increment(1), a: FieldValue.increment(3) } },
      { merge: true },
    );
    await ref.set({ readAt: { b: 9 } }, { merge: true });
    const data = (await ref.get()).data();
    assert.deepEqual(data, {
      participants: ['a', 'b'],
      unread: { a: 5, b: 1 },
      readAt: { a: 1, b: 9 },
    });
  });

  it('set without merge replaces; create fails when the doc exists', async () => {
    const db = createFakeFirestore();
    const ref = db.collection('x').doc('1');
    await ref.create({ a: 1, b: 2 });
    await ref.set({ c: 3 });
    assert.deepEqual((await ref.get()).data(), { c: 3 });
    await assert.rejects(ref.create({ d: 4 }), (err) => err.code === 6);
    assert.equal((await db.collection('x').doc('missing').get()).exists, false);
  });

  it('rejects undefined values like Firestore', async () => {
    const db = createFakeFirestore();
    await assert.rejects(db.collection('x').doc('1').set({ a: undefined }), /undefined/);
  });

  it('batches are atomic', async () => {
    const db = createFakeFirestore();
    await db.collection('x').doc('exists').set({ a: 1 });
    const batch = db.batch();
    batch.set(db.collection('x').doc('new'), { b: 1 });
    batch.create(db.collection('x').doc('exists'), { c: 1 });
    await assert.rejects(batch.commit());
    assert.equal((await db.collection('x').doc('new').get()).exists, false);
  });

  it('queries: where on Timestamps, orderBy, limit, array-contains, subcollections', async () => {
    const db = createFakeFirestore();
    const msgs = db.collection('chats').doc('a_b').collection('messages');
    for (const ms of [30, 10, 20, 40])
      await msgs.doc(`m${ms}`).set({ timestamp: Timestamp.fromMillis(ms) });
    await msgs.doc('no-ts').set({ text: 'x' });
    const snap = await msgs
      .where('timestamp', '<', Timestamp.fromMillis(40))
      .orderBy('timestamp', 'desc')
      .limit(2)
      .get();
    assert.deepEqual(
      snap.docs.map((d) => d.id),
      ['m30', 'm20'],
    );
    // A subcollection document is not part of the parent collection.
    await db
      .collection('chats')
      .doc('a_b')
      .set({ participants: ['a', 'b'] });
    await db
      .collection('chats')
      .doc('b_c')
      .set({ participants: ['b', 'c'] });
    const chats = await db.collection('chats').where('participants', 'array-contains', 'a').get();
    assert.deepEqual(
      chats.docs.map((d) => d.id),
      ['a_b'],
    );
    assert.equal((await db.collection('chats').get()).size, 2);
  });

  it('runTransaction: atomic commit, reads before writes, retries on contention', async () => {
    const db = createFakeFirestore();
    const ref = db.collection('c').doc('n');
    await ref.set({ n: 0 });
    const incr = () =>
      db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        await new Promise((r) => setImmediate(r));
        tx.set(ref, { n: snap.data().n + 1 });
      });
    await Promise.all([incr(), incr(), incr()]);
    assert.equal(db.dump('c/n').n, 3); // no lost updates
    assert.ok(db.transactionRetries >= 2);
    await assert.rejects(
      db.runTransaction(async (tx) => {
        tx.set(ref, { n: 9 });
        await tx.get(ref);
      }),
      /reads to be executed before all writes/,
    );
    await assert.rejects(
      db.runTransaction(async (tx) => {
        tx.set(db.collection('c').doc('other'), { a: 1 });
        tx.create(ref, { n: 10 });
      }),
      (err) => err.code === 6,
    );
    assert.equal(db.dump('c/other'), undefined); // atomic: nothing written
    assert.equal(db.dump('c/n').n, 3);
  });

  it('Timestamp', () => {
    const t = Timestamp.fromMillis(1234567);
    assert.equal(t.toMillis(), 1234567);
    assert.equal(t.seconds, 1234);
    assert.equal(t.toDate().getTime(), 1234567);
    assert.ok(t.isEqual(Timestamp.fromMillis(1234567)));
  });

  it('returned data is a copy', async () => {
    const db = createFakeFirestore();
    const ref = db.collection('x').doc('1');
    await ref.set({ m: { a: 1 } });
    const data = (await ref.get()).data();
    data.m.a = 2;
    assert.equal((await ref.get()).data().m.a, 1);
  });
});
