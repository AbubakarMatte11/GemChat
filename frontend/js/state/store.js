/**
 * Small observable store with a pure reducer (no DOM access — unit-testable in Node).
 *
 * State shape:
 *   me              { uid, name, email, picture } | null
 *   contacts        { [peerId]: Contact }
 *   contactsStatus  'idle' | 'loading' | 'ready' | 'error'
 *   conversations   { [peerId]: { id, peerId, lastMessage, updatedAt, unreadCount, peerReadAt, peerDeliveredAt } }
 *   messages        { [peerId]: { items, hasMore, status, loadingOlder, olderError, stale } }
 *   activePeerId    string | null
 *   unreadOnOpen    unread count of the active conversation when it was opened (the
 *                   "N unread messages" divider; captured before opening marks it read)
 *   typing          { [peerId]: { [userId]: true } }
 *   connection      'connecting' | 'connected' | 'reconnecting' | 'offline'
 *   search          string
 */

import {
  BUDDY_ID,
  conversationIdFor,
  sameClientMessage,
  findMessageIndex,
  mergeMessages,
  replaceWithNewestPage,
  upsertMessage,
} from './messages.js';

export function createInitialState() {
  return {
    me: null,
    contacts: {},
    contactsStatus: 'idle',
    contactsError: null,
    conversations: {},
    messages: {},
    activePeerId: null,
    unreadOnOpen: 0,
    typing: {},
    connection: 'connecting',
    search: '',
  };
}

/** Observable store. Subscribers receive (state, action, prevState). */
export function createStore(reducer, initialState) {
  let state = initialState;
  const listeners = new Set();
  return {
    getState: () => state,
    dispatch(action) {
      const prev = state;
      state = reducer(state, action);
      if (state !== prev) for (const fn of [...listeners]) fn(state, action, prev);
      return action;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

const emptyMessages = () => ({
  items: [],
  hasMore: false,
  status: 'idle',
  loadingOlder: false,
  olderError: null,
  stale: false,
});

function emptyConversation(myId, peerId) {
  return {
    id: myId ? conversationIdFor(myId, peerId) : null,
    peerId,
    lastMessage: null,
    updatedAt: 0,
    unreadCount: 0,
    peerReadAt: 0,
    peerDeliveredAt: 0,
  };
}

const setIn = (obj, key, value) => ({ ...obj, [key]: value });

function omit(obj, key) {
  const copy = { ...obj };
  delete copy[key];
  return copy;
}

function newerMessage(a, b) {
  if (!a) return b;
  if (!b) return a;
  // clientIds are client-chosen, so they only identify a message together with its author.
  const sameMessage = (a.id && a.id === b.id) || sameClientMessage(a, b);
  if (sameMessage) return b.id || !a.id ? b : a;
  return b.createdAt >= a.createdAt ? b : a;
}

/** Merge watermarks: they only move forward (receipts never downgrade). */
function withWatermarks(conv, peerReadAt, peerDeliveredAt) {
  const read = Math.max(conv.peerReadAt || 0, peerReadAt || 0);
  const delivered = Math.max(conv.peerDeliveredAt || 0, peerDeliveredAt || 0, read);
  if (read === conv.peerReadAt && delivered === conv.peerDeliveredAt) return conv;
  return { ...conv, peerReadAt: read, peerDeliveredAt: delivered };
}

function getConversation(state, peerId) {
  return state.conversations[peerId] || emptyConversation(state.me?.uid, peerId);
}

export function reducer(state, action) {
  switch (action.type) {
    case 'session/started':
      return { ...state, me: action.me };

    case 'contacts/loading':
      return { ...state, contactsStatus: 'loading', contactsError: null };

    case 'contacts/loaded': {
      const contacts = {};
      for (const c of action.contacts) {
        const prev = state.contacts[c.uid];
        contacts[c.uid] = { ...prev, ...c };
      }
      return { ...state, contacts, contactsStatus: 'ready', contactsError: null };
    }

    case 'contacts/failed':
      return { ...state, contactsStatus: 'error', contactsError: action.error ?? 'error' };

    case 'conversations/loaded': {
      const conversations = { ...state.conversations };
      for (const server of action.conversations) {
        const prev =
          conversations[server.peerId] || emptyConversation(state.me?.uid, server.peerId);
        let conv = {
          ...prev,
          id: server.id || prev.id,
          lastMessage: newerMessage(prev.lastMessage, server.lastMessage),
          updatedAt: Math.max(prev.updatedAt || 0, server.updatedAt || 0),
          // The open, visible chat is being read right now: a server count fetched before
          // our (debounced) read receipt landed must not bring the badge back.
          unreadCount:
            action.readPeerId === server.peerId
              ? 0
              : Math.max(0, server.unreadCount ?? prev.unreadCount ?? 0),
        };
        conv = withWatermarks(conv, server.peerReadAt, server.peerDeliveredAt);
        conversations[server.peerId] = conv;
      }
      return { ...state, conversations };
    }

    case 'messages/loading': {
      const prev = state.messages[action.peerId] || emptyMessages();
      const next = action.older
        ? { ...prev, loadingOlder: true, olderError: null }
        : { ...prev, status: prev.status === 'ready' ? 'ready' : 'loading', refreshing: true };
      return { ...state, messages: setIn(state.messages, action.peerId, next) };
    }

    case 'messages/loaded': {
      const { peerId, older } = action;
      const prev = state.messages[peerId] || emptyMessages();
      const page = action.messages || [];
      const items = older
        ? mergeMessages(prev.items, page)
        : replaceWithNewestPage(prev.items, page);
      const next = older
        ? { ...prev, items, hasMore: Boolean(action.hasMore), loadingOlder: false }
        : {
            ...prev,
            items,
            hasMore: Boolean(action.hasMore),
            status: 'ready',
            stale: false,
            refreshing: false,
          };
      let conv = getConversation(state, peerId);
      conv = withWatermarks(conv, action.peerReadAt, action.peerDeliveredAt);
      const last = items.length ? items[items.length - 1] : null;
      if (last && !older) {
        const lastMessage = newerMessage(conv.lastMessage, last);
        if (lastMessage !== conv.lastMessage) {
          conv = { ...conv, lastMessage, updatedAt: Math.max(conv.updatedAt, last.createdAt) };
        }
      }
      return {
        ...state,
        messages: setIn(state.messages, peerId, next),
        conversations: setIn(state.conversations, peerId, conv),
      };
    }

    case 'messages/failed': {
      const prev = state.messages[action.peerId] || emptyMessages();
      const next = action.older
        ? { ...prev, loadingOlder: false, olderError: action.error ?? 'error' }
        : {
            ...prev,
            status: prev.status === 'ready' ? 'ready' : 'error',
            refreshing: false,
          };
      return { ...state, messages: setIn(state.messages, action.peerId, next) };
    }

    case 'messages/invalidate': {
      const messages = {};
      for (const [peerId, list] of Object.entries(state.messages)) {
        messages[peerId] = peerId === action.exceptPeerId ? list : { ...list, stale: true };
      }
      return { ...state, messages };
    }

    case 'message/added': {
      // Optimistic messages, acks and `message:new` all go through here.
      const { peerId, message } = action;
      const list = state.messages[peerId];
      let isNew = true;
      let messages = state.messages;
      if (list) {
        const result = upsertMessage(list.items, message);
        isNew = result.isNew;
        if (result.items !== list.items) {
          messages = setIn(messages, peerId, { ...list, items: result.items });
        }
      }
      let conv = getConversation(state, peerId);
      const lm = conv.lastMessage;
      if (lm && ((message.id && lm.id === message.id) || sameClientMessage(lm, message))) {
        isNew = false;
      }
      const lastMessage = newerMessage(lm, message);
      conv = {
        ...conv,
        lastMessage,
        updatedAt: Math.max(conv.updatedAt || 0, message.createdAt || 0),
        unreadCount: conv.unreadCount + (isNew && action.countUnread ? 1 : 0),
      };
      let typing = state.typing;
      if (typing[peerId]?.[message.authorId]) {
        typing = setIn(typing, peerId, omit(typing[peerId], message.authorId));
      }
      return {
        ...state,
        messages,
        typing,
        conversations: setIn(state.conversations, peerId, conv),
      };
    }

    case 'message/failed':
    case 'message/retrying': {
      const list = state.messages[action.peerId];
      if (!list) return state;
      const idx = findMessageIndex(list.items, {
        clientId: action.clientId,
        authorId: state.me?.uid,
      });
      if (idx < 0 || list.items[idx].id) return state; // already confirmed by the server
      const localStatus = action.type === 'message/failed' ? 'failed' : 'pending';
      const items = list.items.slice();
      items[idx] = { ...items[idx], localStatus };
      let conversations = state.conversations;
      const conv = conversations[action.peerId];
      if (
        conv?.lastMessage &&
        !conv.lastMessage.id &&
        sameClientMessage(conv.lastMessage, { clientId: action.clientId, authorId: state.me?.uid })
      ) {
        conversations = setIn(conversations, action.peerId, {
          ...conv,
          lastMessage: { ...conv.lastMessage, localStatus },
        });
      }
      return {
        ...state,
        conversations,
        messages: setIn(state.messages, action.peerId, { ...list, items }),
      };
    }

    case 'receipt/updated': {
      const { peerId, userId, kind, at } = action;
      let conv = getConversation(state, peerId);
      if (userId === state.me?.uid) {
        // Another tab of mine read the conversation.
        if (kind !== 'read' || conv.unreadCount === 0) return state;
        conv = { ...conv, unreadCount: 0 };
      } else {
        const next = kind === 'read' ? withWatermarks(conv, at, at) : withWatermarks(conv, 0, at);
        if (next === conv) return state;
        conv = next;
      }
      return { ...state, conversations: setIn(state.conversations, peerId, conv) };
    }

    case 'conversation/markedRead': {
      const conv = state.conversations[action.peerId];
      if (!conv || conv.unreadCount === 0) return state;
      return {
        ...state,
        conversations: setIn(state.conversations, action.peerId, { ...conv, unreadCount: 0 }),
      };
    }

    case 'chat/opened':
      if (state.activePeerId === action.peerId) return state;
      return {
        ...state,
        activePeerId: action.peerId,
        unreadOnOpen: state.conversations[action.peerId]?.unreadCount || 0,
      };

    case 'chat/closed':
      if (state.activePeerId === null) return state;
      return { ...state, activePeerId: null, unreadOnOpen: 0 };

    case 'typing/changed': {
      const { peerId, userId, isTyping } = action;
      const current = state.typing[peerId] || {};
      if (Boolean(current[userId]) === Boolean(isTyping)) return state;
      const next = isTyping ? { ...current, [userId]: true } : omit(current, userId);
      return { ...state, typing: setIn(state.typing, peerId, next) };
    }

    case 'presence/changed': {
      const contact = state.contacts[action.userId];
      if (!contact) return state;
      if (contact.online === action.online && contact.lastSeen === action.lastSeen) return state;
      return {
        ...state,
        contacts: setIn(state.contacts, action.userId, {
          ...contact,
          online: Boolean(action.online),
          lastSeen: action.lastSeen ?? contact.lastSeen ?? null,
        }),
      };
    }

    case 'connection/changed':
      if (state.connection === action.status) return state;
      return { ...state, connection: action.status };

    case 'search/changed':
      if (state.search === action.query) return state;
      return { ...state, search: action.query };

    default:
      return state;
  }
}

// ---------------------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------------------

const collator =
  typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { sensitivity: 'base' }) : null;
const compareNames = (a, b) =>
  collator
    ? collator.compare(a.name || '', b.name || '')
    : (a.name || '').localeCompare(b.name || '');

/** Activity timestamp used to sort conversations. */
export function lastActivity(conv) {
  if (!conv) return 0;
  return Math.max(conv.lastMessage?.createdAt || 0, conv.lastMessage ? conv.updatedAt || 0 : 0);
}

/**
 * Sidebar order: Buddy pinned first, then conversations by last activity (newest first), then
 * the remaining contacts alphabetically.
 * @returns {{ peerId: string, contact: any, conversation: any | null, isTyping: boolean }[]}
 */
export function selectSidebarItems(state) {
  const all = Object.values(state.contacts);
  const toItem = (contact) => ({
    peerId: contact.uid,
    contact,
    conversation: state.conversations[contact.uid] || null,
    isTyping: Object.keys(state.typing[contact.uid] || {}).length > 0,
  });
  const buddy = all.filter((c) => c.uid === BUDDY_ID || c.isBot).map(toItem);
  const people = all.filter((c) => c.uid !== BUDDY_ID && !c.isBot).map(toItem);
  const withChats = people
    .filter((i) => i.conversation?.lastMessage)
    .sort(
      (a, b) =>
        lastActivity(b.conversation) - lastActivity(a.conversation) ||
        compareNames(a.contact, b.contact),
    );
  const rest = people
    .filter((i) => !i.conversation?.lastMessage)
    .sort((a, b) => compareNames(a.contact, b.contact));
  return [...buddy, ...withChats, ...rest];
}

const fold = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

/** Filter sidebar items by name or e-mail (case- and accent-insensitive). */
export function filterSidebarItems(items, query) {
  const q = fold(query).trim();
  if (!q) return items;
  return items.filter(
    (item) => fold(item.contact.name).includes(q) || fold(item.contact.email).includes(q),
  );
}

/**
 * Total unread messages, counting only conversations the user can see and open (known
 * contacts and Buddy): a deleted user's conversation could never be cleared.
 */
export function selectTotalUnread(state) {
  let total = 0;
  for (const [peerId, conv] of Object.entries(state.conversations)) {
    if (peerId === BUDDY_ID || state.contacts[peerId]) total += conv.unreadCount || 0;
  }
  return total;
}

/** Who is typing in the conversation with `peerId` (user ids). */
export function selectTypingUsers(state, peerId) {
  return Object.keys(state.typing[peerId] || {});
}
