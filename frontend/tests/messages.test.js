import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUDDY_ID,
  authorKind,
  buildTimeline,
  computeStatus,
  conversationIdFor,
  findFirstUnread,
  mentionsBuddy,
  messageKey,
  normaliseOutgoingText,
  peerIdFromConversationId,
  replaceWithNewestPage,
  sameClientMessage,
  unreadLabel,
  upsertMessage,
} from '../js/state/messages.js';

const ME = 'alice';
const PEER = 'bob';
const at = (iso) => Date.parse(iso);
let seq = 0;
const msg = (over = {}) => ({
  id: `m${++seq}`,
  conversationId: conversationIdFor(ME, PEER),
  authorId: ME,
  authorName: 'Alice',
  text: 'hi',
  type: 'text',
  createdAt: 1000,
  clientId: null,
  ...over,
});

describe('ids', () => {
  test('conversationIdFor sorts participants', () => {
    assert.equal(conversationIdFor('b', 'a'), 'a_b');
    assert.equal(conversationIdFor('a', 'b'), 'a_b');
  });

  test('peerIdFromConversationId', () => {
    assert.equal(peerIdFromConversationId('alice_bob', 'alice'), 'bob');
    assert.equal(peerIdFromConversationId('alice_bob', 'bob'), 'alice');
    assert.equal(peerIdFromConversationId('UID123_buddy-ai', 'UID123'), 'buddy-ai');
    assert.equal(peerIdFromConversationId('x_y', 'alice'), null);
    assert.equal(peerIdFromConversationId('', 'alice'), null);
  });

  test('messageKey prefers clientId (stable through reconciliation), scoped by author', () => {
    assert.equal(messageKey({ id: 'x', authorId: 'alice', clientId: 'c1' }), 'c:alice:c1');
    assert.equal(messageKey({ id: '', authorId: 'alice', clientId: 'c1' }), 'c:alice:c1');
    assert.equal(messageKey({ id: 'x', clientId: null }), 'i:x');
  });

  test('two authors sharing a clientId get different keys', () => {
    const mine = { id: '', authorId: ME, clientId: 'shared' };
    const spoof = { id: 'p1', authorId: PEER, clientId: 'shared' };
    assert.notEqual(messageKey(mine), messageKey(spoof));
    assert.equal(sameClientMessage(mine, spoof), false);
    assert.equal(sameClientMessage(mine, { ...mine, id: 'srv' }), true);
  });

  test('authorKind', () => {
    assert.equal(authorKind({ authorId: ME, type: 'text' }, ME), 'me');
    assert.equal(authorKind({ authorId: PEER, type: 'text' }, ME), 'peer');
    assert.equal(authorKind({ authorId: BUDDY_ID, type: 'ai' }, ME), 'ai');
  });
});

describe('computeStatus from watermarks', () => {
  const m = msg({ createdAt: 5000 });
  test('local states win', () => {
    assert.equal(computeStatus({ ...m, localStatus: 'pending' }, { peerReadAt: 9999 }), 'pending');
    assert.equal(computeStatus({ ...m, localStatus: 'failed' }, {}), 'failed');
    assert.equal(computeStatus({ ...m, id: '' }, {}), 'pending');
  });
  test('sent / delivered / read', () => {
    assert.equal(computeStatus(m, { peerReadAt: 0, peerDeliveredAt: 0 }), 'sent');
    assert.equal(computeStatus(m, { peerReadAt: 0, peerDeliveredAt: 4999 }), 'sent');
    assert.equal(computeStatus(m, { peerReadAt: 0, peerDeliveredAt: 5000 }), 'delivered');
    assert.equal(computeStatus(m, { peerReadAt: 5000, peerDeliveredAt: 0 }), 'read');
    assert.equal(computeStatus(m, { peerReadAt: 6000, peerDeliveredAt: 6000 }), 'read');
    assert.equal(computeStatus(m, undefined), 'sent');
  });
});

describe('upsertMessage', () => {
  test('inserts in createdAt order', () => {
    const a = msg({ createdAt: 1 });
    const c = msg({ createdAt: 3 });
    const b = msg({ createdAt: 2 });
    const { items, isNew } = upsertMessage([a, c], b);
    assert.equal(isNew, true);
    assert.deepEqual(
      items.map((m) => m.createdAt),
      [1, 2, 3],
    );
  });

  test('dedupes by id', () => {
    const a = msg({ createdAt: 1 });
    const { items, isNew } = upsertMessage([a], { ...a });
    assert.equal(isNew, false);
    assert.equal(items.length, 1);
  });

  test('reconciles optimistic message by clientId and drops local status', () => {
    const local = msg({ id: '', clientId: 'c1', createdAt: 2000, localStatus: 'pending' });
    const server = msg({ id: 'srv1', clientId: 'c1', createdAt: 1500 });
    const other = msg({ createdAt: 1800, authorId: PEER });
    const { items, isNew } = upsertMessage([other, local], server);
    assert.equal(isNew, false);
    assert.equal(items.length, 2);
    assert.equal(items[0].id, 'srv1', 're-sorted by server time');
    assert.equal(items[0].localStatus, undefined);
  });

  test('ack and message:new for the same message produce one bubble', () => {
    const local = msg({ id: '', clientId: 'c2', localStatus: 'pending' });
    const server = msg({ id: 'srv2', clientId: 'c2' });
    let items = upsertMessage([], local).items;
    items = upsertMessage(items, server).items; // ack
    const second = upsertMessage(items, { ...server }); // message:new echo
    assert.equal(second.items.length, 1);
    assert.equal(second.isNew, false);
  });

  test('a late local update never downgrades a confirmed message', () => {
    const server = msg({ id: 'srv3', clientId: 'c3' });
    const { items } = upsertMessage([server], { ...server, id: '', localStatus: 'failed' });
    assert.equal(items[0].id, 'srv3');
    assert.equal(items[0].localStatus, undefined);
  });

  test('same clientId from different authors is not merged', () => {
    const mine = msg({ clientId: 'same' });
    const theirs = msg({ clientId: 'same', authorId: PEER });
    assert.equal(upsertMessage([mine], theirs).items.length, 2);
  });

  test('a peer copying my clientId cannot hijack my pending bubble', () => {
    const pending = msg({ id: '', clientId: 'mine-1', localStatus: 'pending', createdAt: 2000 });
    const spoof = msg({ id: 'evil', clientId: 'mine-1', authorId: PEER, text: 'gotcha' });
    const { items, isNew } = upsertMessage([pending], spoof);
    assert.equal(isNew, true);
    assert.equal(items.length, 2);
    const stillMine = items.find((m) => m.authorId === ME);
    assert.equal(stillMine.localStatus, 'pending');
    assert.equal(stillMine.text, 'hi');
    const keys = buildTimeline(items, { myId: ME, timeZone: 'UTC', locale: 'en-GB' })
      .filter((t) => t.kind === 'message')
      .map((t) => t.key);
    assert.equal(new Set(keys).size, 2, 'timeline keys stay unique');
  });
});

describe('replaceWithNewestPage', () => {
  test('keeps local and newer messages, drops stale ones', () => {
    const old = msg({ createdAt: 1 });
    const pageA = msg({ createdAt: 10 });
    const pageB = msg({ createdAt: 20 });
    const local = msg({ id: '', clientId: 'l', createdAt: 25, localStatus: 'failed' });
    const newer = msg({ createdAt: 30 });
    const items = replaceWithNewestPage([old, local, newer], [pageA, pageB]);
    assert.deepEqual(
      items.map((m) => m.createdAt),
      [10, 20, 25, 30],
    );
  });
});

describe('buildTimeline', () => {
  const opts = { myId: ME, locale: 'en-GB', timeZone: 'UTC', now: at('2026-03-12T12:00:00Z') };

  test('date separators across midnight', () => {
    const items = [
      msg({ createdAt: at('2026-03-11T23:58:00Z') }),
      msg({ createdAt: at('2026-03-11T23:59:00Z') }),
      msg({ createdAt: at('2026-03-12T00:01:00Z') }),
    ];
    const timeline = buildTimeline(items, opts);
    assert.deepEqual(
      timeline.map((t) => (t.kind === 'date' ? t.label : 'm')),
      ['Yesterday', 'm', 'm', 'Today', 'm'],
    );
    // Midnight breaks the group even though the messages are 2 minutes apart.
    const msgs = timeline.filter((t) => t.kind === 'message');
    assert.equal(msgs[1].groupEnd, true);
    assert.equal(msgs[2].groupStart, true);
  });

  test('groups consecutive messages by the same author', () => {
    const t0 = at('2026-03-12T10:00:00Z');
    const items = [
      msg({ createdAt: t0 }),
      msg({ createdAt: t0 + 1000 }),
      msg({ createdAt: t0 + 2000, authorId: PEER }),
      msg({ createdAt: t0 + 3000 }),
      msg({ createdAt: t0 + 60 * 60 * 1000 }), // an hour later → new group
    ];
    const flags = buildTimeline(items, opts)
      .filter((t) => t.kind === 'message')
      .map((t) => [t.author, t.groupStart, t.groupEnd]);
    assert.deepEqual(flags, [
      ['me', true, false],
      ['me', false, true],
      ['peer', true, true],
      ['me', true, true],
      ['me', true, true],
    ]);
  });

  test('status for my messages only, author label for Buddy in human chats', () => {
    const t0 = at('2026-03-12T10:00:00Z');
    const items = [
      msg({ createdAt: t0 }),
      msg({ createdAt: t0 + 10, authorId: BUDDY_ID, type: 'ai' }),
      msg({ createdAt: t0 + 20, authorId: BUDDY_ID, type: 'ai' }),
    ];
    const tl = buildTimeline(items, {
      ...opts,
      watermarks: { peerReadAt: t0, peerDeliveredAt: t0 },
    });
    const [mine, ai1, ai2] = tl.filter((t) => t.kind === 'message');
    assert.equal(mine.status, 'read');
    assert.equal(ai1.status, null);
    assert.equal(ai1.showAuthor, true);
    assert.equal(ai2.showAuthor, false);
    const buddyChat = buildTimeline(items, { ...opts, isBuddyChat: true });
    assert.equal(buddyChat.filter((t) => t.kind === 'message')[1].showAuthor, false);
  });

  test('empty list', () => {
    assert.deepEqual(buildTimeline([], opts), []);
  });

  test('puts the unread divider before the first unread message and splits the group there', () => {
    const t0 = at('2026-03-12T10:00:00Z');
    const items = [
      msg({ createdAt: t0, authorId: PEER }),
      msg({ createdAt: t0 + 1000, authorId: PEER }),
      msg({ createdAt: t0 + 2000, authorId: PEER }),
    ];
    const tl = buildTimeline(items, { ...opts, unread: { key: messageKey(items[1]), count: 2 } });
    assert.deepEqual(
      tl.map((t) => t.kind),
      ['date', 'message', 'unread', 'message', 'message'],
    );
    const divider = tl[2];
    assert.equal(divider.key, 'unread');
    assert.equal(divider.label, '2 unread messages');
    const msgs = tl.filter((t) => t.kind === 'message');
    assert.deepEqual(
      msgs.map((t) => [t.groupStart, t.groupEnd]),
      [
        [true, true],
        [true, false],
        [false, true],
      ],
    );
  });

  test('after a date separator, and not at all without a matching key', () => {
    const items = [msg({ createdAt: at('2026-03-12T10:00:00Z'), authorId: PEER })];
    const first = buildTimeline(items, {
      ...opts,
      unread: { key: messageKey(items[0]), count: 1 },
    });
    assert.deepEqual(
      first.map((t) => t.kind),
      ['date', 'unread', 'message'],
    );
    const none = buildTimeline(items, { ...opts, unread: { key: 'i:gone', count: 1 } });
    assert.equal(
      none.some((t) => t.kind === 'unread'),
      false,
    );
  });
});

describe('unread divider helpers', () => {
  const t0 = 1000;
  const mine = (n) => msg({ createdAt: t0 + n, authorId: ME });
  const peers = (n) => msg({ createdAt: t0 + n, authorId: PEER });
  const ai = (n) => msg({ createdAt: t0 + n, authorId: BUDDY_ID, type: 'ai' });

  test('findFirstUnread counts back over messages not written by me', () => {
    const items = [peers(1), mine(2), peers(3), ai(4), mine(5), peers(6)];
    const at = (i) => ({ key: messageKey(items[i]), complete: true });
    assert.deepEqual(findFirstUnread(items, ME, 1), at(5));
    assert.deepEqual(findFirstUnread(items, ME, 2), at(3));
    assert.deepEqual(findFirstUnread(items, ME, 3), at(2));
  });

  test('counts back from endKey, so messages that arrived later are not counted', () => {
    const items = [peers(1), peers(2), peers(3), peers(4)];
    assert.deepEqual(findFirstUnread(items, ME, 2, messageKey(items[2])), {
      key: messageKey(items[1]),
      complete: true,
    });
    assert.equal(findFirstUnread(items, ME, 2, 'i:not-loaded'), null);
  });

  test('more unread than loaded → the earliest loaded incoming message, incomplete', () => {
    const items = [mine(1), peers(2), peers(3)];
    assert.deepEqual(findFirstUnread(items, ME, 50), {
      key: messageKey(items[1]),
      complete: false,
    });
  });

  test('nothing unread, or nothing incoming → null', () => {
    assert.equal(findFirstUnread([peers(1)], ME, 0), null);
    assert.equal(findFirstUnread([mine(1)], ME, 3), null);
    assert.equal(findFirstUnread([], ME, 3), null);
  });

  test('unreadLabel', () => {
    assert.equal(unreadLabel(1), '1 unread message');
    assert.equal(unreadLabel(7), '7 unread messages');
  });
});

describe('outgoing text', () => {
  test('normaliseOutgoingText', () => {
    assert.deepEqual(normaliseOutgoingText('  hi  '), { ok: true, text: 'hi' });
    assert.equal(normaliseOutgoingText('   ').ok, false);
    assert.equal(normaliseOutgoingText('x'.repeat(4001)).reason, 'too_long');
    assert.equal(normaliseOutgoingText(` ${'x'.repeat(4000)} `).ok, true);
  });

  test('mentionsBuddy', () => {
    assert.equal(mentionsBuddy('@buddy hello'), true);
    assert.equal(mentionsBuddy('@Buddy, hi'), true);
    assert.equal(mentionsBuddy('@buddyx hi'), false);
    assert.equal(mentionsBuddy('hey @buddy'), false);
  });
});
