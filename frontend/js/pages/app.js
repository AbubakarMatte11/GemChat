/**
 * App entry point (index.html): auth guard, data loading, socket wiring and UI composition.
 */

import { config } from '../config.js';
import { getIdToken, onUserChanged, signOutUser, waitForInitialUser } from '../firebase.js';
import { createApi, errorMessage, isTransientError } from '../api.js';
import { createSocket } from '../socket.js';
import { createInitialState, createStore, reducer, selectTotalUnread } from '../state/store.js';
import { BUDDY_ID, conversationIdFor, peerIdFromConversationId } from '../state/messages.js';
import { byTestId, setHidden, setText } from '../ui/dom.js';
import { hydrateIcons } from '../ui/icons.js';
import { documentTitle, firstName } from '../ui/format.js';
import { createSidebar } from '../ui/sidebar.js';
import { createChatView } from '../ui/chat-view.js';
import { createProfileDrawer } from '../ui/profile-drawer.js';
import { showToast } from '../ui/toast.js';
import { watchTheme } from '../ui/theme.js';

const TYPING_TIMEOUT_MS = 6000;
const RECEIPT_DEBOUNCE_MS = 250;
const CONNECTING_BANNER_DELAY_MS = 1500;
const OLDER_RETRY_COOLDOWN_MS = 5000;

watchTheme();

const initialUser = await waitForInitialUser();
if (!initialUser) {
  window.location.replace('/login.html');
} else {
  start(initialUser);
}

function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** @param {any} user Firebase user */
function start(user) {
  const appRoot = byTestId(document, 'app');
  const banner = byTestId(document, 'connection-banner');
  const bannerText = /** @type {HTMLElement} */ (banner.querySelector('.connection-banner__text'));
  const mobileQuery = window.matchMedia('(max-width: 768px)');

  hydrateIcons(document);

  const store = createStore(reducer, createInitialState());
  const api = createApi({ baseUrl: config.apiBaseUrl, getToken: getIdToken });
  const myId = user.uid;
  store.dispatch({
    type: 'session/started',
    me: {
      uid: user.uid,
      name: user.displayName || user.email || 'You',
      email: user.email ?? null,
      picture: user.photoURL ?? null,
    },
  });

  let signingOut = false;
  const isAttentive = () => document.visibilityState === 'visible';

  // ----------------------------------------------------------------------------------
  // Socket
  // ----------------------------------------------------------------------------------

  let everConnected = false;
  const realtime = createSocket({
    url: config.apiBaseUrl,
    getToken: getIdToken,
    onStatus: (status) => {
      store.dispatch({ type: 'connection/changed', status });
      if (status === 'connected') {
        const reconnect = everConnected;
        everConnected = true;
        onConnected(reconnect);
      }
    },
    onUnauthorized: () => signOutAndRedirect('Your session has expired. Please sign in again.'),
  });

  // ----------------------------------------------------------------------------------
  // Data loading
  // ----------------------------------------------------------------------------------

  // Transient failures (offline, 503 "unavailable", timeouts) retry with backoff.
  let sidebarRetryTimer = 0;
  let sidebarRetryAttempt = 0;
  function retrySidebarLater(error) {
    if (!isTransientError(error) || signingOut) return;
    clearTimeout(sidebarRetryTimer);
    const delay = Math.min(30_000, 2000 * 2 ** sidebarRetryAttempt++);
    sidebarRetryTimer = window.setTimeout(loadSidebarData, delay);
  }

  async function loadSidebarData() {
    clearTimeout(sidebarRetryTimer);
    store.dispatch({ type: 'contacts/loading' });
    const [contacts, conversations] = await Promise.allSettled([
      api.getContacts(),
      api.getConversations(),
    ]);
    if (contacts.status === 'fulfilled') {
      sidebarRetryAttempt = 0;
      store.dispatch({ type: 'contacts/loaded', contacts: contacts.value });
    } else {
      if (handleAuthFailure(contacts.reason)) return;
      store.dispatch({ type: 'contacts/failed', error: contacts.reason?.code });
      retrySidebarLater(contacts.reason);
      if (Object.keys(store.getState().contacts).length > 0) {
        showToast(errorMessage(contacts.reason, 'Couldn’t refresh contacts.'), { level: 'error' });
      }
    }
    if (conversations.status === 'fulfilled') {
      dispatchConversations(conversations.value);
    } else if (contacts.status === 'fulfilled') {
      if (handleAuthFailure(conversations.reason)) return;
      showToast(errorMessage(conversations.reason, 'Couldn’t load your conversations.'), {
        level: 'error',
      });
    }
  }

  /** Server unread counts may predate a read of the open chat: keep it at 0 if visible. */
  function dispatchConversations(conversations) {
    const active = store.getState().activePeerId;
    store.dispatch({
      type: 'conversations/loaded',
      conversations,
      readPeerId: active && isAttentive() ? active : null,
    });
  }

  async function refreshConversations() {
    try {
      dispatchConversations(await api.getConversations());
    } catch (error) {
      handleAuthFailure(error);
    }
  }

  let contactsRefreshTimer = 0;
  function refreshContactsSoon() {
    clearTimeout(contactsRefreshTimer);
    contactsRefreshTimer = window.setTimeout(async () => {
      try {
        store.dispatch({ type: 'contacts/loaded', contacts: await api.getContacts() });
      } catch (error) {
        handleAuthFailure(error);
      }
    }, 500);
  }

  async function loadMe() {
    try {
      const me = await api.getMe();
      if (me) store.dispatch({ type: 'session/started', me: { ...store.getState().me, ...me } });
    } catch {
      /* the Firebase profile is a fine fallback */
    }
  }

  const inflightLatest = new Map();
  function loadLatest(peerId) {
    if (inflightLatest.has(peerId)) return inflightLatest.get(peerId);
    store.dispatch({ type: 'messages/loading', peerId });
    const promise = api
      .getMessages(peerId)
      .then((page) => {
        store.dispatch({
          type: 'messages/loaded',
          peerId,
          messages: page.messages || [],
          hasMore: page.hasMore,
          peerReadAt: page.peerReadAt,
          peerDeliveredAt: page.peerDeliveredAt,
        });
      })
      .catch((error) => {
        if (handleAuthFailure(error)) return;
        store.dispatch({ type: 'messages/failed', peerId, error: error?.code });
        if (store.getState().messages[peerId]?.items.length) {
          showToast(errorMessage(error, 'Couldn’t refresh messages.'), { level: 'error' });
        }
      })
      .finally(() => inflightLatest.delete(peerId));
    inflightLatest.set(peerId, promise);
    return promise;
  }

  const olderFailedAt = new Map();
  async function loadOlder(peerId) {
    const list = store.getState().messages[peerId];
    if (!list || list.loadingOlder || !list.hasMore) return;
    if (Date.now() - (olderFailedAt.get(peerId) || 0) < OLDER_RETRY_COOLDOWN_MS) return;
    const oldest = list.items.find((m) => m.id);
    if (!oldest) return;
    store.dispatch({ type: 'messages/loading', peerId, older: true });
    try {
      const page = await api.getMessages(peerId, { before: oldest.createdAt });
      store.dispatch({
        type: 'messages/loaded',
        peerId,
        older: true,
        messages: page.messages || [],
        hasMore: page.hasMore,
        peerReadAt: page.peerReadAt,
        peerDeliveredAt: page.peerDeliveredAt,
      });
    } catch (error) {
      if (handleAuthFailure(error)) return;
      olderFailedAt.set(peerId, Date.now());
      store.dispatch({ type: 'messages/failed', peerId, older: true, error: error?.code });
      showToast(errorMessage(error, 'Couldn’t load older messages.'), { level: 'error' });
    }
  }

  function handleAuthFailure(error) {
    if (error?.code === 'unauthorized') {
      signOutAndRedirect('Your session has expired. Please sign in again.');
      return true;
    }
    return false;
  }

  // ----------------------------------------------------------------------------------
  // Receipts
  // ----------------------------------------------------------------------------------

  const receiptTimers = new Map();
  function sendReceipt(event, peerId) {
    if (!realtime.connected) return; // re-sent on (re)connect
    realtime.emitWithAck(event, { peerId }).catch(() => {});
  }
  function emitReceipt(event, peerId) {
    const key = `${event}:${peerId}`;
    clearTimeout(receiptTimers.get(key));
    receiptTimers.set(
      key,
      window.setTimeout(() => {
        receiptTimers.delete(key);
        sendReceipt(event, peerId);
      }, RECEIPT_DEBOUNCE_MS),
    );
  }
  /**
   * Send a pending read receipt now, when leaving its chat. The server stamps reads with its own
   * clock, so a receipt still waiting out the debounce would also mark messages that arrive after
   * the user left as read.
   */
  function flushReadReceipt(peerId) {
    const key = `conversation:read:${peerId}`;
    if (!receiptTimers.has(key)) return;
    clearTimeout(receiptTimers.get(key));
    receiptTimers.delete(key);
    sendReceipt('conversation:read', peerId);
  }

  /** Mark the open conversation as read (only when the user can actually see it). */
  function markRead(peerId) {
    if (!peerId || !isAttentive()) return;
    store.dispatch({ type: 'conversation/markedRead', peerId });
    emitReceipt('conversation:read', peerId);
  }

  // ----------------------------------------------------------------------------------
  // Sending
  // ----------------------------------------------------------------------------------

  function deliver(peerId, message) {
    realtime
      .emitWithAck('message:send', { peerId, text: message.text, clientId: message.clientId })
      .then((data) => {
        if (data?.message) store.dispatch({ type: 'message/added', peerId, message: data.message });
      })
      .catch((error) => {
        store.dispatch({ type: 'message/failed', peerId, clientId: message.clientId });
        if (error?.code && error.code !== 'timeout')
          showToast(errorMessage(error, 'Message not sent.'), { level: 'error' });
      });
  }

  function send(peerId, text) {
    const state = store.getState();
    const items = state.messages[peerId]?.items || [];
    const last = items[items.length - 1];
    const message = {
      id: '',
      conversationId: conversationIdFor(myId, peerId),
      authorId: myId,
      authorName: state.me?.name || 'You',
      text,
      type: 'text',
      createdAt: Math.max(Date.now(), (last?.createdAt || 0) + 1),
      clientId: uuid(),
      localStatus: 'pending',
    };
    store.dispatch({ type: 'message/added', peerId, message });
    deliver(peerId, message);
  }

  function retry(peerId, clientId) {
    const message = store
      .getState()
      .messages[peerId]?.items.find((m) => m.clientId === clientId && m.authorId === myId && !m.id);
    if (!message) return;
    store.dispatch({ type: 'message/retrying', peerId, clientId });
    deliver(peerId, message);
  }

  function sendTyping(peerId, isTyping) {
    if (peerId === BUDDY_ID) return;
    realtime.emitVolatile('typing', { peerId, isTyping });
  }

  // ----------------------------------------------------------------------------------
  // Navigation
  // ----------------------------------------------------------------------------------

  function openChat(peerId) {
    const state = store.getState();
    // Focus after the queued render has revealed the chat panel.
    const focusComposer = () => {
      if (!window.matchMedia('(pointer: coarse)').matches) queueMicrotask(chatView.focusComposer);
    };
    if (state.activePeerId === peerId) {
      focusComposer();
      return;
    }
    if (state.activePeerId) flushReadReceipt(state.activePeerId);
    store.dispatch({ type: 'chat/opened', peerId });
    if (mobileQuery.matches && !history.state?.gemchatChat) {
      history.pushState({ gemchatChat: true }, '');
    }
    const list = store.getState().messages[peerId];
    if (!list || list.status !== 'ready' || list.stale) loadLatest(peerId);
    markRead(peerId);
    focusComposer();
  }

  function closeChat() {
    chatView.stopTyping();
    const peerId = store.getState().activePeerId;
    if (peerId) flushReadReceipt(peerId);
    store.dispatch({ type: 'chat/closed' });
    // Return focus to the contact we came from.
    if (peerId) {
      requestAnimationFrame(() =>
        document
          .querySelector(`[data-testid="contact-item"][data-peer-id="${CSS.escape(peerId)}"]`)
          ?.focus(),
      );
    }
  }

  function back() {
    if (history.state?.gemchatChat) history.back();
    else closeChat();
  }

  window.addEventListener('popstate', () => {
    if (store.getState().activePeerId && !history.state?.gemchatChat) closeChat();
  });

  // ----------------------------------------------------------------------------------
  // Socket events
  // ----------------------------------------------------------------------------------

  const typingTimers = new Map();
  function setTyping(peerId, userId, isTyping) {
    const key = `${peerId}|${userId}`;
    clearTimeout(typingTimers.get(key));
    typingTimers.delete(key);
    store.dispatch({ type: 'typing/changed', peerId, userId, isTyping });
    if (isTyping) {
      typingTimers.set(
        key,
        window.setTimeout(() => {
          typingTimers.delete(key);
          store.dispatch({ type: 'typing/changed', peerId, userId, isTyping: false });
        }, TYPING_TIMEOUT_MS),
      );
    }
  }

  realtime.on('message:new', (payload) => {
    const message = payload?.message;
    if (!message) return;
    const peerId = peerIdFromConversationId(message.conversationId, myId);
    if (!peerId) return;
    const state = store.getState();
    const mine = message.authorId === myId;
    const isOpen = state.activePeerId === peerId && isAttentive();
    if (typingTimers.has(`${peerId}|${message.authorId}`))
      setTyping(peerId, message.authorId, false);
    store.dispatch({ type: 'message/added', peerId, message, countUnread: !mine && !isOpen });
    if (!mine) {
      emitReceipt('conversation:delivered', peerId);
      if (isOpen) markRead(peerId);
    }
    if (!state.contacts[peerId]) refreshContactsSoon();
  });

  realtime.on('receipt:update', (payload) => {
    const peerId = peerIdFromConversationId(payload?.conversationId, myId);
    if (!peerId) return;
    store.dispatch({
      type: 'receipt/updated',
      peerId,
      userId: payload.userId,
      kind: payload.type,
      at: payload.at,
    });
  });

  realtime.on('typing', (payload) => {
    const peerId = peerIdFromConversationId(payload?.conversationId, myId);
    if (!peerId || payload.userId === myId) return;
    setTyping(peerId, payload.userId, Boolean(payload.isTyping));
  });

  realtime.on('presence:update', (payload) => {
    if (!payload?.userId || payload.userId === myId) return;
    if (!store.getState().contacts[payload.userId]) {
      if (payload.online) refreshContactsSoon(); // someone new signed up
      return;
    }
    store.dispatch({
      type: 'presence/changed',
      userId: payload.userId,
      online: payload.online,
      lastSeen: payload.lastSeen,
    });
  });

  realtime.on('notice', (payload) => {
    if (!payload?.text) return;
    showToast(payload.text, { level: payload.level === 'error' ? 'error' : 'info' });
    // A Buddy failure ends its "typing".
    const peerId = peerIdFromConversationId(payload.conversationId, myId);
    if (peerId) setTyping(peerId, BUDDY_ID, false);
  });

  function onConnected(isReconnect) {
    if (isReconnect) {
      // We may have missed events while offline: refresh everything that can be stale.
      for (const key of [...typingTimers.keys()]) {
        const [peerId, userId] = key.split('|');
        setTyping(peerId, userId, false);
      }
      const active = store.getState().activePeerId;
      store.dispatch({ type: 'messages/invalidate', exceptPeerId: active });
      refreshConversations();
      refreshContactsSoon();
      if (active) loadLatest(active);
    }
    const active = store.getState().activePeerId;
    if (active) markRead(active);
  }

  // ----------------------------------------------------------------------------------
  // UI
  // ----------------------------------------------------------------------------------

  const drawer = createProfileDrawer({
    drawer: byTestId(document, 'profile-drawer'),
    backdrop: /** @type {HTMLElement} */ (document.getElementById('drawer-backdrop')),
    appRoot,
    onSignOut: () => signOutAndRedirect(),
  });

  const sidebar = createSidebar({
    root: appRoot,
    store,
    onSelect: openChat,
    onRetry: loadSidebarData,
    onOpenProfile: (trigger) => drawer.open(store.getState().me, trigger),
  });

  const chatView = createChatView({
    root: appRoot,
    store,
    actions: {
      loadOlder,
      reload: loadLatest,
      retry,
      send,
      typing: sendTyping,
      back,
      openBuddy: () => openChat(BUDDY_ID),
    },
  });

  let bannerTimer = 0;
  let lastBannerStatus = '';
  function renderBanner(status) {
    if (status === lastBannerStatus) return;
    lastBannerStatus = status;
    clearTimeout(bannerTimer);
    const show = (text) => {
      setText(bannerText, text);
      banner.dataset.status = status;
      setHidden(banner, false);
      document.body.classList.add('has-banner');
    };
    if (status === 'connected') {
      setHidden(banner, true);
      document.body.classList.remove('has-banner');
    } else if (status === 'connecting') {
      bannerTimer = window.setTimeout(() => show('Connecting…'), CONNECTING_BANNER_DELAY_MS);
    } else if (status === 'offline') {
      show('You’re offline. Waiting for network…');
    } else {
      show('Reconnecting…');
    }
  }

  function renderWelcome(me) {
    setText(document.getElementById('welcome-title'), `Welcome, ${firstName(me?.name, me?.email)}`);
  }

  let renderQueued = false;
  let forceNext = false;
  function render() {
    renderQueued = false;
    const force = forceNext;
    forceNext = false;
    const state = store.getState();
    sidebar.render(state, { force });
    chatView.render(state, { force });
    renderBanner(state.connection);
    renderWelcome(state.me);
    const title = documentTitle(selectTotalUnread(state));
    if (document.title !== title) document.title = title;
  }
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(render);
  }
  store.subscribe(scheduleRender);

  // Relative times ("Today", "last seen …") age: refresh them periodically.
  window.setInterval(() => {
    forceNext = true;
    scheduleRender();
  }, 30_000);

  // ----------------------------------------------------------------------------------
  // Global listeners
  // ----------------------------------------------------------------------------------

  const onAttention = () => {
    const active = store.getState().activePeerId;
    if (active && isAttentive()) markRead(active);
  };
  document.addEventListener('visibilitychange', onAttention);
  window.addEventListener('focus', onAttention);

  window.addEventListener('offline', () =>
    store.dispatch({ type: 'connection/changed', status: 'offline' }),
  );
  window.addEventListener('online', () => {
    // The socket can survive a short network drop; otherwise reconnect now instead of
    // waiting out the backoff timer.
    if (realtime.connected) {
      store.dispatch({ type: 'connection/changed', status: 'connected' });
    } else {
      store.dispatch({ type: 'connection/changed', status: 'reconnecting' });
      realtime.reconnectNow();
    }
  });

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !drawer.isOpen()) {
      event.preventDefault();
      if (store.getState().activePeerId && mobileQuery.matches) back();
      sidebar.focusSearch();
    }
  });

  onUserChanged((current) => {
    if (!current && !signingOut) window.location.replace('/login.html');
  });

  async function signOutAndRedirect(reason) {
    if (signingOut) return;
    signingOut = true;
    try {
      realtime.disconnect();
    } catch {
      /* ignore */
    }
    try {
      await signOutUser();
    } catch {
      /* redirect regardless */
    }
    if (reason) {
      try {
        sessionStorage.setItem('gemchat.signedOutReason', reason);
      } catch {
        /* ignore */
      }
    }
    window.location.replace('/login.html');
  }

  // ----------------------------------------------------------------------------------
  // Boot
  // ----------------------------------------------------------------------------------

  render();
  setHidden(appRoot, false);
  appRoot.removeAttribute('aria-busy');
  document.getElementById('boot')?.remove();
  loadMe();
  loadSidebarData();
}
