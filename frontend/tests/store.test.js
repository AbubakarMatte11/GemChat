import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialState,
  createStore,
  filterSidebarItems,
  reducer,
  selectSidebarItems,
  selectTotalUnread,
} from '../js/state/store.js';
import { BUDDY_ID } from '../js/state/messages.js';

const ME = { uid: 'alice', name: 'Alice', email: 'alice@example.com', picture: null };
const contact = (uid, name, extra = {}) => ({
  uid,
  name,
  email: `${uid}@example.com`,
  picture: null,
  online: false,
  lastSeen: null,
  isBot: false,
  ...extra,
});
const CONTACTS = [
  contact(BUDDY_ID, 'Buddy', { isBot: true, online: true, email: null }),
  contact('zoe', 'Zoë Zimmer'),
  contact('bob', 'Bob Brown'),
  contact('carol', 'carol Clark'),
];
let seq = 0;
const message = (over = {}) => ({
  id: `m${++seq}`,
  conversationId: 'alice_bob',
  authorId: 'bob',
  authorName: 'Bob',
  text: 'hello',
  type: 'text',
  createdAt: 1000 + seq,
  clientId: null,
  ...over,
});

function run(...actions) {
  return actions.reduce(reducer, createInitialState());
}
const base = () => [
  { type: 'session/started', me: ME },
  { type: 'contacts/loaded', contacts: CONTACTS },
];

describe('createStore', () => {
  test('notifies subscribers only on change and supports unsubscribe', () => {
    const store = createStore(reducer, createInitialState());
    const calls = [];
    const off = store.subscribe((state, action) => calls.push(action.type));
    store.dispatch({ type: 'search/changed', query: 'a' });
    store.dispatch({ type: 'search/changed', query: 'a' }); // no-op
    store.dispatch({ type: 'unknown' });
    off();
    store.dispatch({ type: 'search/changed', query: 'b' });
    assert.deepEqual(calls, ['search/changed']);
    assert.equal(store.getState().search, 'b');
  });
});

describe('messages reducer', () => {
  test('optimistic send reconciles with the ack and dedupes the message:new echo', () => {
    const local = message({
      id: '',
      authorId: 'alice',
      clientId: 'c1',
      localStatus: 'pending',
      createdAt: 5000,
    });
    const server = { ...local, id: 'srv', createdAt: 4990, localStatus: undefined };
    delete server.localStatus;
    let s = run(...base(), {
      type: 'messages/loaded',
      peerId: 'bob',
      messages: [],
      hasMore: false,
    });
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: local });
    assert.equal(s.messages.bob.items.length, 1);
    assert.equal(s.conversations.bob.lastMessage.clientId, 'c1');
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: server }); // ack
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: server, countUnread: true }); // echo
    assert.equal(s.messages.bob.items.length, 1);
    assert.equal(s.messages.bob.items[0].id, 'srv');
    assert.equal(s.conversations.bob.lastMessage.id, 'srv');
    assert.equal(s.conversations.bob.unreadCount, 0);
  });

  test('timeout marks pending as failed; retry back to pending; ack after failure wins', () => {
    const local = message({ id: '', authorId: 'alice', clientId: 'c9', localStatus: 'pending' });
    let s = run(...base(), { type: 'messages/loaded', peerId: 'bob', messages: [] });
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: local });
    s = reducer(s, { type: 'message/failed', peerId: 'bob', clientId: 'c9' });
    assert.equal(s.messages.bob.items[0].localStatus, 'failed');
    assert.equal(s.conversations.bob.lastMessage.localStatus, 'failed', 'sidebar preview follows');
    s = reducer(s, { type: 'message/retrying', peerId: 'bob', clientId: 'c9' });
    assert.equal(s.messages.bob.items[0].localStatus, 'pending');
    s = reducer(s, {
      type: 'message/added',
      peerId: 'bob',
      message: { ...local, id: 'srv9', localStatus: undefined },
    });
    const after = reducer(s, { type: 'message/failed', peerId: 'bob', clientId: 'c9' });
    assert.equal(after, s, 'failing a confirmed message is a no-op');
  });

  test('unread counting: increments once per new incoming message', () => {
    const m = message();
    let s = run(...base());
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: m, countUnread: true });
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: m, countUnread: true }); // duplicate
    assert.equal(s.conversations.bob.unreadCount, 1);
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: message(), countUnread: true });
    assert.equal(s.conversations.bob.unreadCount, 2);
    s = reducer(s, {
      type: 'message/added',
      peerId: 'bob',
      message: message(),
      countUnread: false,
    });
    assert.equal(s.conversations.bob.unreadCount, 2);
    assert.equal(selectTotalUnread(s), 2);
    s = reducer(s, { type: 'conversation/markedRead', peerId: 'bob' });
    assert.equal(s.conversations.bob.unreadCount, 0);
    assert.equal(selectTotalUnread(s), 0);
  });

  test('a read receipt from my other tab clears unread', () => {
    let s = run(...base());
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: message(), countUnread: true });
    s = reducer(s, {
      type: 'receipt/updated',
      peerId: 'bob',
      userId: 'alice',
      kind: 'read',
      at: 99999,
    });
    assert.equal(s.conversations.bob.unreadCount, 0);
  });

  test('watermarks only move forward; read implies delivered', () => {
    let s = run(...base());
    s = reducer(s, {
      type: 'receipt/updated',
      peerId: 'bob',
      userId: 'bob',
      kind: 'read',
      at: 500,
    });
    assert.equal(s.conversations.bob.peerReadAt, 500);
    assert.equal(s.conversations.bob.peerDeliveredAt, 500);
    const same = reducer(s, {
      type: 'receipt/updated',
      peerId: 'bob',
      userId: 'bob',
      kind: 'delivered',
      at: 100,
    });
    assert.equal(same, s);
    s = reducer(s, {
      type: 'messages/loaded',
      peerId: 'bob',
      messages: [],
      peerReadAt: 10,
      peerDeliveredAt: 900,
    });
    assert.equal(s.conversations.bob.peerReadAt, 500);
    assert.equal(s.conversations.bob.peerDeliveredAt, 900);
  });

  test('older pages merge without duplicates and keep order', () => {
    const a = message({ createdAt: 1 });
    const b = message({ createdAt: 2 });
    const c = message({ createdAt: 3 });
    let s = run(...base(), {
      type: 'messages/loaded',
      peerId: 'bob',
      messages: [b, c],
      hasMore: true,
    });
    s = reducer(s, { type: 'messages/loading', peerId: 'bob', older: true });
    assert.equal(s.messages.bob.loadingOlder, true);
    s = reducer(s, {
      type: 'messages/loaded',
      peerId: 'bob',
      messages: [a, b],
      hasMore: false,
      older: true,
    });
    assert.deepEqual(
      s.messages.bob.items.map((m) => m.createdAt),
      [1, 2, 3],
    );
    assert.equal(s.messages.bob.hasMore, false);
    assert.equal(s.messages.bob.loadingOlder, false);
  });

  test('incoming message clears the author typing flag', () => {
    let s = run(...base(), {
      type: 'typing/changed',
      peerId: 'bob',
      userId: 'bob',
      isTyping: true,
    });
    assert.deepEqual(Object.keys(s.typing.bob), ['bob']);
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: message() });
    assert.deepEqual(Object.keys(s.typing.bob), []);
  });

  test('conversations/loaded merges server data', () => {
    const last = message({ createdAt: 7000 });
    let s = run(...base());
    s = reducer(s, {
      type: 'conversations/loaded',
      conversations: [
        {
          id: 'alice_bob',
          peerId: 'bob',
          lastMessage: last,
          updatedAt: 7000,
          unreadCount: 4,
          peerReadAt: 1,
          peerDeliveredAt: 2,
        },
      ],
    });
    assert.equal(s.conversations.bob.unreadCount, 4);
    assert.equal(s.conversations.bob.lastMessage.id, last.id);
    assert.equal(s.conversations.bob.peerDeliveredAt, 2);
  });

  test('presence updates contacts', () => {
    let s = run(...base());
    s = reducer(s, { type: 'presence/changed', userId: 'bob', online: true, lastSeen: null });
    assert.equal(s.contacts.bob.online, true);
    s = reducer(s, { type: 'presence/changed', userId: 'bob', online: false, lastSeen: 1234 });
    assert.equal(s.contacts.bob.lastSeen, 1234);
    assert.equal(reducer(s, { type: 'presence/changed', userId: 'nobody', online: true }), s);
  });
});

describe('sidebar selectors', () => {
  test('Buddy pinned, conversations by activity, then contacts alphabetically', () => {
    let s = run(...base());
    s = reducer(s, {
      type: 'message/added',
      peerId: 'zoe',
      message: message({ conversationId: 'alice_zoe', authorId: 'zoe', createdAt: 100 }),
    });
    s = reducer(s, {
      type: 'message/added',
      peerId: 'carol',
      message: message({ conversationId: 'alice_carol', authorId: 'carol', createdAt: 200 }),
    });
    assert.deepEqual(
      selectSidebarItems(s).map((i) => i.peerId),
      [BUDDY_ID, 'carol', 'zoe', 'bob'],
    );
    s = reducer(s, {
      type: 'message/added',
      peerId: 'zoe',
      message: message({ conversationId: 'alice_zoe', authorId: 'alice', createdAt: 300 }),
    });
    assert.deepEqual(
      selectSidebarItems(s).map((i) => i.peerId),
      [BUDDY_ID, 'zoe', 'carol', 'bob'],
    );
  });

  test('Buddy stays first even with older activity', () => {
    let s = run(...base());
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: message({ createdAt: 9e12 }) });
    assert.equal(selectSidebarItems(s)[0].peerId, BUDDY_ID);
  });

  test('alphabetical order is case-insensitive', () => {
    const s = run(...base());
    assert.deepEqual(
      selectSidebarItems(s).map((i) => i.peerId),
      [BUDDY_ID, 'bob', 'carol', 'zoe'],
    );
  });

  test('filter by name or e-mail, accent-insensitive', () => {
    const items = selectSidebarItems(run(...base()));
    assert.deepEqual(
      filterSidebarItems(items, 'zoe').map((i) => i.peerId),
      ['zoe'],
    );
    assert.deepEqual(
      filterSidebarItems(items, 'BOB@').map((i) => i.peerId),
      ['bob'],
    );
    assert.deepEqual(filterSidebarItems(items, 'nobody'), []);
    assert.equal(filterSidebarItems(items, '  ').length, 4);
  });

  test('typing flag is exposed on sidebar items', () => {
    const s = run(...base(), {
      type: 'typing/changed',
      peerId: 'bob',
      userId: 'bob',
      isTyping: true,
    });
    assert.equal(selectSidebarItems(s).find((i) => i.peerId === 'bob').isTyping, true);
  });
});

describe('review fixes', () => {
  test('a spoofed clientId from the peer does not replace my last message preview', () => {
    const local = message({
      id: '',
      authorId: 'alice',
      clientId: 'c-own',
      localStatus: 'pending',
      createdAt: 5000,
    });
    let s = run(...base(), { type: 'messages/loaded', peerId: 'bob', messages: [] });
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: local });
    const spoof = message({ id: 'evil', authorId: 'bob', clientId: 'c-own', createdAt: 4000 });
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: spoof, countUnread: true });
    assert.equal(s.messages.bob.items.length, 2);
    assert.equal(s.conversations.bob.lastMessage.authorId, 'alice', 'older spoof does not win');
    assert.equal(s.conversations.bob.unreadCount, 1, 'counted as a new message');
    // Failing my message must not touch a spoofed preview either.
    s = reducer(s, { type: 'message/failed', peerId: 'bob', clientId: 'c-own' });
    assert.equal(s.messages.bob.items.find((m) => m.authorId === 'alice').localStatus, 'failed');
    assert.equal(s.messages.bob.items.find((m) => m.authorId === 'bob').localStatus, undefined);
  });

  test('conversations/loaded keeps the open, visible chat at 0 unread', () => {
    const server = (peerId, unreadCount) => ({
      id: `alice_${peerId}`,
      peerId,
      lastMessage: message({ conversationId: `alice_${peerId}`, authorId: peerId }),
      updatedAt: 1,
      unreadCount,
      peerReadAt: 0,
      peerDeliveredAt: 0,
    });
    let s = run(...base(), { type: 'chat/opened', peerId: 'bob' });
    s = reducer(s, {
      type: 'conversations/loaded',
      conversations: [server('bob', 3), server('carol', 2)],
      readPeerId: 'bob',
    });
    assert.equal(s.conversations.bob.unreadCount, 0);
    assert.equal(s.conversations.carol.unreadCount, 2);
    s = reducer(s, {
      type: 'conversations/loaded',
      conversations: [server('bob', 3)],
      readPeerId: null,
    });
    assert.equal(s.conversations.bob.unreadCount, 3, 'hidden tab keeps the server count');
  });

  test('chat/opened remembers the unread count before the chat is marked read', () => {
    let s = run(...base());
    for (let i = 0; i < 3; i += 1) {
      s = reducer(s, {
        type: 'message/added',
        peerId: 'bob',
        message: message(),
        countUnread: true,
      });
    }
    s = reducer(s, { type: 'chat/opened', peerId: 'bob' });
    assert.equal(s.unreadOnOpen, 3);
    s = reducer(s, { type: 'conversation/markedRead', peerId: 'bob' });
    assert.equal(s.conversations.bob.unreadCount, 0);
    assert.equal(s.unreadOnOpen, 3, 'kept for the divider while the chat stays open');
    s = reducer(s, { type: 'chat/opened', peerId: 'carol' });
    assert.equal(s.unreadOnOpen, 0);
    s = reducer(s, { type: 'chat/opened', peerId: 'bob' });
    assert.equal(s.unreadOnOpen, 0, 'already read');
    s = reducer(s, { type: 'chat/closed' });
    assert.equal(s.unreadOnOpen, 0);
  });

  test('unread total ignores conversations with unknown peers but counts Buddy', () => {
    let s = run(...base());
    const ghost = message({ conversationId: 'alice_ghost', authorId: 'ghost' });
    s = reducer(s, { type: 'message/added', peerId: 'ghost', message: ghost, countUnread: true });
    assert.equal(selectTotalUnread(s), 0);
    const ai = message({ conversationId: 'alice_buddy-ai', authorId: BUDDY_ID, type: 'ai' });
    s = reducer(s, { type: 'message/added', peerId: BUDDY_ID, message: ai, countUnread: true });
    s = reducer(s, { type: 'message/added', peerId: 'bob', message: message(), countUnread: true });
    assert.equal(selectTotalUnread(s), 2);
  });
});
