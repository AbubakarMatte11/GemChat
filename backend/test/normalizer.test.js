'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeMessage,
  normalizeLastMessage,
  toMillis,
} = require('../src/services/messageNormalizer');
const { Timestamp } = require('../src/testing/fake-firestore');

const ts = Timestamp.fromMillis(1_700_000_000_123);

describe('message normalisation', () => {
  it('current shape passes through', () => {
    const m = normalizeMessage('m1', 'a_b', {
      authorId: 'a',
      authorName: 'Ann',
      text: 'hello',
      type: 'text',
      clientId: 'c1',
      timestamp: ts,
    });
    assert.deepEqual(m, {
      id: 'm1',
      conversationId: 'a_b',
      authorId: 'a',
      authorName: 'Ann',
      text: 'hello',
      type: 'text',
      createdAt: 1_700_000_000_123,
      clientId: 'c1',
    });
  });

  it('legacy doc with author object', () => {
    const m = normalizeMessage('m2', 'a_b', {
      message: 'old hi',
      author: { uid: 'a', name: 'Ann Lee', email: 'ann@x.com' },
      roomId: 'a_b',
      time: '10:00 AM',
      status: 'read',
      timestamp: ts,
    });
    assert.deepEqual(m, {
      id: 'm2',
      conversationId: 'a_b',
      authorId: 'a',
      authorName: 'Ann Lee',
      text: 'old hi',
      type: 'text',
      createdAt: 1_700_000_000_123,
      clientId: null,
    });
  });

  it('legacy author object without a name uses the email local part', () => {
    const m = normalizeMessage('m', 'a_b', {
      message: 'x',
      author: { uid: 'a', name: null, email: 'ann.lee@x.com' },
      timestamp: ts,
    });
    assert.equal(m.authorName, 'ann.lee');
  });

  it("legacy 'Buddy AI' string author becomes buddy-ai / ai", () => {
    const m = normalizeMessage('m3', 'a_b', {
      message: 'I am Buddy',
      author: 'Buddy AI',
      roomId: 'a_b',
      time: '10:01 AM',
      status: 'sent',
      timestamp: ts,
    });
    assert.equal(m.authorId, 'buddy-ai');
    assert.equal(m.authorName, 'Buddy');
    assert.equal(m.type, 'ai');
    assert.equal(m.text, 'I am Buddy');
  });

  it('never leaks legacy fields (roomId, time, status, author)', () => {
    const m = normalizeMessage('m', 'a_b', {
      message: 'x',
      author: { uid: 'a', name: 'A', email: 'a@x' },
      roomId: 'evil',
      status: 'read',
      time: 't',
      timestamp: ts,
    });
    assert.deepEqual(Object.keys(m).sort(), [
      'authorId',
      'authorName',
      'clientId',
      'conversationId',
      'createdAt',
      'id',
      'text',
      'type',
    ]);
    assert.equal(m.conversationId, 'a_b');
  });

  it('garbage documents degrade safely', () => {
    const m = normalizeMessage('m', 'a_b', {});
    assert.equal(m.authorId, 'unknown');
    assert.equal(m.authorName, 'Unknown user');
    assert.equal(m.text, '');
    assert.equal(m.createdAt, 0);
  });

  it('toMillis handles Timestamp, Date, number', () => {
    assert.equal(toMillis(ts), 1_700_000_000_123);
    assert.equal(toMillis(new Date(5)), 5);
    assert.equal(toMillis(7), 7);
    assert.equal(toMillis('x'), 0);
    assert.equal(toMillis(null), 0);
  });

  it('lastMessage summaries', () => {
    assert.equal(normalizeLastMessage('a_b', null), null);
    assert.equal(normalizeLastMessage('a_b', { text: 'no id' }), null);
    const m = normalizeLastMessage('a_b', {
      id: 'm',
      authorId: 'buddy-ai',
      authorName: 'Buddy',
      text: 'hey',
      type: 'ai',
      clientId: null,
      createdAt: 42,
    });
    assert.equal(m.createdAt, 42);
    assert.equal(m.type, 'ai');
  });
});
