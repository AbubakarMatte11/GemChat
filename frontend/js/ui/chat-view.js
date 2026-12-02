import { byTestId, h, setHidden, setText } from './dom.js';
import { createAvatar } from './avatar.js';
import { icon } from './icons.js';
import { formatFullDateTime, formatPresence, formatTime, truncate } from './format.js';
import { linkify, parseMarkdownCached, toDom, toPlainText } from './markdown.js';
import { statusIcon, statusLabel } from './sidebar.js';
import { createComposer } from './composer.js';
import { BUDDY_ID, buildTimeline, findFirstUnread, messageKey } from '../state/messages.js';
import { selectTypingUsers } from '../state/store.js';

const NEAR_BOTTOM_PX = 120;
const LOAD_OLDER_THRESHOLD_PX = 160;

const BUDDY_SUGGESTIONS = [
  'Explain how WebSockets work in simple terms',
  'Give me three ideas for a weekend project',
  'Help me write a friendly reminder message',
];

/**
 * Conversation pane: header, message timeline, typing indicator and composer.
 *
 * @param {{
 *   root: HTMLElement,
 *   store: any,
 *   actions: {
 *     loadOlder: (peerId: string) => void,
 *     reload: (peerId: string) => void,
 *     retry: (peerId: string, clientId: string) => void,
 *     send: (peerId: string, text: string) => void,
 *     typing: (peerId: string, isTyping: boolean) => void,
 *     back: () => void,
 *     openBuddy: () => void,
 *   },
 * }} deps
 */
export function createChatView({ root, store, actions }) {
  const welcome = byTestId(root, 'welcome-screen');
  const panel = byTestId(root, 'chat-panel');
  const backButton = byTestId(panel, 'chat-back');
  const headerAvatar = /** @type {HTMLElement} */ (panel.querySelector('#chat-peer-avatar'));
  const peerName = byTestId(panel, 'chat-peer-name');
  const peerChip = /** @type {HTMLElement} */ (panel.querySelector('#chat-peer-chip'));
  const peerStatus = byTestId(panel, 'chat-peer-status');
  const list = byTestId(panel, 'message-list');
  const itemsEl = /** @type {HTMLElement} */ (list.querySelector('#message-items'));
  const listState = /** @type {HTMLElement} */ (list.querySelector('#message-state'));
  const olderSpinner = byTestId(panel, 'load-older-spinner');
  const typingIndicator = byTestId(panel, 'typing-indicator');
  const typingLabel = /** @type {HTMLElement} */ (typingIndicator.querySelector('.typing__label'));
  const scrollButton = byTestId(panel, 'scroll-to-bottom');
  const scrollCount = /** @type {HTMLElement} */ (
    scrollButton.querySelector('.scroll-bottom__count')
  );
  const live = /** @type {HTMLElement} */ (panel.querySelector('#chat-live'));

  const composer = createComposer({
    root: /** @type {HTMLElement} */ (panel.querySelector('.composer')),
    onSend: (peerId, text) => {
      actions.send(peerId, text);
      // Always follow my own message; replying means the unread messages were seen.
      pendingScrollToBottom = 'smooth';
      unreadMarker = null;
      unreadPending = 0;
    },
    onTyping: actions.typing,
  });

  byTestId(root, 'welcome-buddy-button').addEventListener('click', () => actions.openBuddy());
  backButton.addEventListener('click', () => actions.back());

  /** @type {Map<string, HTMLElement>} */
  let nodes = new Map();
  let activePeerId = null;
  let renderedItems = null;
  let renderedWatermarks = null;
  let renderedDay = 0;
  let newCount = 0;
  let initialScrollDone = false;
  /** @type {false | 'instant' | 'smooth'} */
  let pendingScrollToBottom = false;
  let headerSig = '';
  let stateSig = '';
  /** unread count captured when the chat was opened; 0 once the divider's place is final */
  let unreadPending = 0;
  /** @type {string | null} newest message when the history loaded: unread is counted from it */
  let unreadEndKey = null;
  /** @type {{ key: string, count: number } | null} the "N unread messages" divider */
  let unreadMarker = null;

  // ---------------------------------------------------------------------------------
  // Scrolling
  // ---------------------------------------------------------------------------------

  const distanceFromBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight;
  const isNearBottom = () => distanceFromBottom() < NEAR_BOTTOM_PX;

  function scrollToBottom(behavior = 'instant') {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    list.scrollTo({
      top: list.scrollHeight,
      behavior: reduce || behavior === 'instant' ? 'auto' : 'smooth',
    });
    newCount = 0;
    updateScrollButton();
  }

  function updateScrollButton() {
    const show = !isNearBottom();
    setHidden(scrollButton, !show);
    setHidden(scrollCount, !(show && newCount > 0));
    setText(scrollCount, newCount > 99 ? '99+' : String(newCount));
    scrollButton.setAttribute(
      'aria-label',
      newCount > 0 ? `Scroll to latest messages (${newCount} new)` : 'Scroll to latest messages',
    );
  }

  scrollButton.addEventListener('click', () => scrollToBottom('smooth'));

  list.addEventListener(
    'scroll',
    () => {
      if (isNearBottom()) newCount = 0;
      updateScrollButton();
      maybeLoadOlder();
    },
    { passive: true },
  );

  function maybeLoadOlder() {
    if (!activePeerId || !initialScrollDone) return;
    const conv = store.getState().messages[activePeerId];
    if (!conv || conv.status !== 'ready' || !conv.hasMore || conv.loadingOlder) return;
    if (list.scrollTop < LOAD_OLDER_THRESHOLD_PX) actions.loadOlder(activePeerId);
  }

  // ---------------------------------------------------------------------------------
  // Message nodes
  // ---------------------------------------------------------------------------------

  function renderText(message, author) {
    const isAi = author === 'ai';
    const container = h('div', {
      class: ['bubble__text', isAi && 'markdown'],
      'data-testid': 'message-text',
    });
    container.appendChild(toDom(isAi ? parseMarkdownCached(message.text) : linkify(message.text)));
    if (isAi) {
      for (const pre of container.querySelectorAll('pre')) {
        const wrapper = h('div', { class: 'code-block' });
        pre.replaceWith(wrapper);
        const copy = h(
          'button',
          { type: 'button', class: 'code-block__copy', 'aria-label': 'Copy code' },
          icon('copy', { size: 14 }),
          h('span', null, 'Copy'),
        );
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(pre.textContent || '');
            setText(copy.querySelector('span'), 'Copied');
            setTimeout(() => setText(copy.querySelector('span'), 'Copy'), 1500);
          } catch {
            /* clipboard unavailable */
          }
        });
        wrapper.append(copy, pre);
      }
    }
    return container;
  }

  function createMessageNode(item) {
    const { message, author } = item;
    const time = h('time', { class: 'bubble__time', 'data-testid': 'message-time' });
    const meta = h('span', { class: 'bubble__meta' }, time);
    const header = h('div', { class: 'bubble__author' });
    const bubble = h('div', { class: 'bubble' }, header, renderText(message, author), meta);
    const el = h(
      'div',
      { class: ['msg', `msg--${author}`], 'data-testid': 'message', 'data-author': author },
      bubble,
    );
    el._refs = { time, meta, header, bubble, status: null, retry: null };
    el._sig = '';
    return el;
  }

  function updateMessageNode(el, item, isBuddyChat) {
    const { message, author, status, groupStart, groupEnd, showAuthor } = item;
    const sig = JSON.stringify([
      message.id,
      message.createdAt,
      status,
      groupStart,
      groupEnd,
      showAuthor,
    ]);
    if (el._sig === sig) return;
    el._sig = sig;
    const refs = el._refs;

    el.dataset.messageId = message.id || '';
    el.dataset.clientId = message.clientId || '';
    el.classList.toggle('msg--group-start', groupStart);
    el.classList.toggle('msg--group-end', groupEnd);

    // Author line: "Buddy · AI" in human chats, the AI chip in the Buddy chat.
    const wantsHeader = author === 'ai' && groupStart;
    refs.header.replaceChildren();
    if (wantsHeader) {
      if (showAuthor && !isBuddyChat)
        refs.header.append(
          h('span', { class: 'bubble__author-name' }, message.authorName || 'Buddy'),
        );
      refs.header.append(h('span', { class: 'ai-chip' }, 'AI'));
    }
    setHidden(refs.header, !wantsHeader);

    setText(refs.time, formatTime(message.createdAt));
    refs.time.setAttribute('datetime', new Date(message.createdAt).toISOString());
    refs.time.setAttribute('title', formatFullDateTime(message.createdAt));

    if (author === 'me') {
      el.dataset.status = status;
      if (!refs.status) {
        refs.status = h('span', {
          class: 'msg-status',
          'data-testid': 'message-status',
          role: 'img',
        });
        refs.meta.appendChild(refs.status);
      }
      refs.status.dataset.status = status;
      refs.status.setAttribute('aria-label', statusLabel(status));
      refs.status.replaceChildren(statusIcon(status, 16));

      if (status === 'failed') {
        if (!refs.retry) {
          refs.retry = h(
            'button',
            { type: 'button', class: 'msg__retry', 'data-testid': 'message-retry' },
            icon('alert', { size: 14 }),
            h('span', null, 'Not sent · Retry'),
          );
          refs.retry.addEventListener('click', () => {
            if (activePeerId && message.clientId) actions.retry(activePeerId, el.dataset.clientId);
          });
          el.appendChild(refs.retry);
        }
      } else if (refs.retry) {
        refs.retry.remove();
        refs.retry = null;
      }
    }
  }

  function createDateNode(item) {
    return h(
      'div',
      { class: 'date-separator', 'data-testid': 'date-separator', role: 'separator' },
      h('span', null, item.label),
    );
  }

  function createUnreadNode(item) {
    return h(
      'div',
      { class: 'unread-separator', 'data-testid': 'unread-separator', role: 'separator' },
      h('span', null, item.label),
    );
  }

  /** Keyed reconciliation of the timeline. Returns info about what changed. */
  function reconcile(timeline, isBuddyChat) {
    const seen = new Set();
    const created = [];
    let prev = null;
    for (const item of timeline) {
      let el = nodes.get(item.key);
      if (!el) {
        if (item.kind === 'date') el = createDateNode(item);
        else if (item.kind === 'unread') el = createUnreadNode(item);
        else el = createMessageNode(item);
        if (initialScrollDone && item.kind === 'message') el.classList.add('msg--appear');
        nodes.set(item.key, el);
        if (item.kind === 'message') created.push(item);
      }
      if (item.kind === 'message') updateMessageNode(el, item, isBuddyChat);
      else setText(el.firstChild, item.label);
      seen.add(item.key);
      const expected = prev ? prev.nextSibling : itemsEl.firstChild;
      if (expected !== el) itemsEl.insertBefore(el, expected);
      prev = el;
    }
    for (const [key, el] of nodes) {
      if (!seen.has(key)) {
        el.remove();
        nodes.delete(key);
      }
    }
    return { created };
  }

  // ---------------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------------

  function peerFor(state, peerId) {
    return (
      state.contacts[peerId] ||
      (peerId === BUDDY_ID
        ? { uid: BUDDY_ID, name: 'Buddy', email: null, picture: null, isBot: true, online: true }
        : {
            uid: peerId,
            name: 'Unknown user',
            email: null,
            picture: null,
            online: false,
            lastSeen: null,
          })
    );
  }

  function activate(state, peerId) {
    activePeerId = peerId;
    nodes = new Map();
    itemsEl.replaceChildren();
    renderedItems = null;
    renderedWatermarks = null;
    newCount = 0;
    initialScrollDone = false;
    pendingScrollToBottom = 'instant';
    headerSig = '';
    stateSig = '';
    unreadPending = state.unreadOnOpen || 0;
    unreadEndKey = null;
    unreadMarker = null;
    setText(live, '');
    const peer = peerFor(state, peerId);
    const isBuddy = peerId === BUDDY_ID || Boolean(peer.isBot);
    composer.setPeer(peer, { isBuddy });
    panel.setAttribute('aria-label', `Conversation with ${peer.name || 'contact'}`);
    panel.classList.toggle('chat--buddy', isBuddy);
  }

  function renderHeader(state, peer, isBuddy, now) {
    const typers = selectTypingUsers(state, peer.uid);
    let status;
    let typing = false;
    if (typers.includes(peer.uid)) {
      status = 'typing…';
      typing = true;
    } else if (typers.includes(BUDDY_ID) && !isBuddy) {
      status = 'Buddy is typing…';
      typing = true;
    } else if (isBuddy) status = 'AI assistant';
    else status = formatPresence(Boolean(peer.online), peer.lastSeen, now);

    const sig = JSON.stringify([peer.uid, peer.name, peer.picture, status]);
    if (sig === headerSig) return;
    const avatarChanged =
      !headerSig ||
      JSON.parse(headerSig).slice(0, 3).join() !== [peer.uid, peer.name, peer.picture].join();
    headerSig = sig;
    if (avatarChanged) headerAvatar.replaceChildren(createAvatar(peer, { size: 'md' }));
    setText(peerName, peer.name || peer.email || 'Unknown user');
    setHidden(peerChip, !isBuddy);
    setText(peerStatus, status);
    peerStatus.classList.toggle('chat-header__status--typing', typing);
    peerStatus.classList.toggle(
      'chat-header__status--online',
      !typing && !isBuddy && Boolean(peer.online),
    );
  }

  function renderListState(kind, isBuddy, peer) {
    if (stateSig === kind) return;
    stateSig = kind;
    if (kind === 'none') {
      listState.replaceChildren();
      setHidden(listState, true);
      return;
    }
    setHidden(listState, false);
    if (kind === 'loading') {
      listState.replaceChildren(
        h(
          'div',
          { class: 'list-loading', role: 'status' },
          h('span', { class: 'spinner' }),
          h('span', { class: 'sr-only' }, 'Loading messages'),
        ),
      );
    } else if (kind === 'error') {
      const retry = h(
        'button',
        { type: 'button', class: 'button button--secondary' },
        icon('refresh', { size: 16 }),
        'Try again',
      );
      retry.addEventListener('click', () => activePeerId && actions.reload(activePeerId));
      listState.replaceChildren(
        h(
          'div',
          { class: 'state', role: 'alert' },
          icon('alert', { size: 28, class: 'state__icon' }),
          h('p', { class: 'state__title' }, 'Couldn’t load messages'),
          retry,
        ),
      );
    } else if (kind === 'empty') {
      if (isBuddy) {
        const chips = BUDDY_SUGGESTIONS.map((text) => {
          const chip = h(
            'button',
            { type: 'button', class: 'suggestion' },
            icon('sparkles', { size: 14 }),
            text,
          );
          chip.addEventListener('click', () => composer.setText(text));
          return chip;
        });
        listState.replaceChildren(
          h(
            'div',
            { class: 'state state--intro' },
            createAvatar(peer, { size: 'xl' }),
            h('p', { class: 'state__title' }, 'Hi, I’m Buddy'),
            h(
              'p',
              { class: 'state__text' },
              'Your AI assistant, powered by Gemini. Ask me anything — I can explain, brainstorm, summarise and write.',
            ),
            h('div', { class: 'suggestions' }, chips),
          ),
        );
      } else {
        listState.replaceChildren(
          h(
            'div',
            { class: 'state state--intro' },
            createAvatar(peer, { size: 'xl' }),
            h('p', { class: 'state__title' }, `Say hello to ${peer.name || 'your contact'}`),
            h(
              'p',
              { class: 'state__text' },
              'Messages are delivered instantly. Start with @buddy to bring the AI into the conversation.',
            ),
          ),
        );
      }
    }
  }

  function announce(created, state, isBuddyChat) {
    const incoming = created.filter((i) => i.author !== 'me');
    if (incoming.length === 0) return;
    const last = incoming[incoming.length - 1].message;
    const name =
      last.authorId === BUDDY_ID || last.type === 'ai'
        ? 'Buddy'
        : last.authorName || state.contacts[last.authorId]?.name || 'New message';
    const text = last.type === 'ai' ? toPlainText(last.text) : last.text;
    setText(live, `${isBuddyChat && name === 'Buddy' ? 'Buddy' : name}: ${truncate(text, 200)}`);
  }

  /**
   * @param {any} state
   * @param {{ force?: boolean }} [opts]
   */
  function render(state, { force = false } = {}) {
    const peerId = state.activePeerId;
    root.classList.toggle('is-chat-open', Boolean(peerId));
    setHidden(welcome, Boolean(peerId));
    setHidden(panel, !peerId);
    if (!peerId) {
      if (activePeerId) {
        composer.setPeer(null);
        activePeerId = null;
        nodes = new Map();
        itemsEl.replaceChildren();
      }
      return;
    }
    if (peerId !== activePeerId) activate(state, peerId);

    const peer = peerFor(state, peerId);
    const isBuddy = peerId === BUDDY_ID || Boolean(peer.isBot);
    const now = Date.now();
    if (force) headerSig = '';
    renderHeader(state, peer, isBuddy, now);

    const conv = state.messages[peerId];
    const watermarks = state.conversations[peerId];
    const items = conv?.items || [];

    // List state (loading / error / empty).
    let kind = 'none';
    if (!conv || (conv.status === 'loading' && items.length === 0) || conv.status === 'idle')
      kind = 'loading';
    else if (conv.status === 'error' && items.length === 0) kind = 'error';
    else if (items.length === 0) kind = 'empty';
    renderListState(kind, isBuddy, peer);

    setHidden(olderSpinner, !conv?.loadingOlder);

    // Typing indicator.
    const typers = selectTypingUsers(state, peerId);
    const showTyping = typers.length > 0;
    const typingWasHidden = typingIndicator.hidden;
    setHidden(typingIndicator, !showTyping);
    if (showTyping) {
      const who = typers.includes(peerId) ? peer.name || 'Contact' : 'Buddy';
      setText(typingLabel, `${who} is typing`);
      typingIndicator.classList.toggle('typing--ai', !typers.includes(peerId) || isBuddy);
    }

    const today = Math.floor(now / 86_400_000);
    const changed =
      force ||
      items !== renderedItems ||
      watermarks?.peerReadAt !== renderedWatermarks?.peerReadAt ||
      watermarks?.peerDeliveredAt !== renderedWatermarks?.peerDeliveredAt ||
      today !== renderedDay;

    if (changed) {
      const wasNearBottom = isNearBottom();
      // Anchor on the first message so content inserted above it (older pages) can be
      // compensated for. (The first child may be a date separator that stays in place.)
      const anchor = /** @type {HTMLElement | null} */ (
        itemsEl.querySelector('[data-testid="message"]')
      );
      const anchorTop = anchor ? anchor.offsetTop : 0;
      const prevScrollTop = list.scrollTop;

      // Place the divider once the history is in. Unread is counted back from the newest
      // message at that point, so later messages don't move it; while the first unread
      // message is in a page not loaded yet, it is placed again as older pages arrive.
      if (unreadPending > 0 && conv?.status === 'ready') {
        if (unreadEndKey === null && items.length > 0) {
          unreadEndKey = messageKey(items[items.length - 1]);
        }
        const found = unreadEndKey
          ? findFirstUnread(items, state.me?.uid, unreadPending, unreadEndKey)
          : null;
        unreadMarker = found ? { key: found.key, count: unreadPending } : null;
        if (!found || found.complete || !conv.hasMore) unreadPending = 0;
      }

      const timeline = buildTimeline(items, {
        myId: state.me?.uid,
        watermarks,
        isBuddyChat: isBuddy,
        now,
        unread: unreadMarker,
      });
      const { created } = reconcile(timeline, isBuddy);
      renderedItems = items;
      renderedWatermarks = watermarks
        ? { peerReadAt: watermarks.peerReadAt, peerDeliveredAt: watermarks.peerDeliveredAt }
        : null;
      renderedDay = today;

      const shift = anchor && anchor.isConnected ? anchor.offsetTop - anchorTop : 0;
      const prepended = shift > 0;
      if (!initialScrollDone) {
        if (conv?.status === 'ready') {
          const divider = unreadMarker ? nodes.get('unread') : null;
          if (divider) scrollToUnread(divider);
          else scrollToBottom('instant');
          initialScrollDone = true;
          pendingScrollToBottom = false;
        }
      } else if (prepended) {
        // Older messages were inserted above: keep the visible content where it was.
        list.scrollTop = prevScrollTop + shift;
        const after = created.filter((i) => isAfter(nodes.get(i.key), anchor));
        if (after.length) {
          newCount += after.filter((i) => i.author !== 'me').length;
        }
      } else if (created.length > 0) {
        const mine = created.some((i) => i.author === 'me');
        if (pendingScrollToBottom || mine || wasNearBottom) {
          scrollToBottom(pendingScrollToBottom === 'instant' ? 'instant' : 'smooth');
          pendingScrollToBottom = false;
        } else {
          newCount += created.filter((i) => i.author !== 'me').length;
        }
        if (initialScrollDone) announce(created, state, isBuddy);
      }
      updateScrollButton();
      // If the first page doesn't fill the viewport, fetch more right away.
      if (initialScrollDone && conv?.hasMore && list.scrollHeight <= list.clientHeight + 8)
        maybeLoadOlderSoon();
    } else if (showTyping && typingWasHidden && isNearBottom()) {
      scrollToBottom('smooth');
    }
  }

  /**
   * Opening a chat with unread messages starts at the divider (or at the bottom when everything
   * after it fits on screen).
   * @param {HTMLElement} divider
   */
  function scrollToUnread(divider) {
    const offset = divider.getBoundingClientRect().top - list.getBoundingClientRect().top;
    list.scrollTop = Math.min(list.scrollTop + offset - 8, list.scrollHeight - list.clientHeight);
    newCount = 0;
    updateScrollButton();
  }

  /** True if node `a` comes after node `b` in document order. */
  function isAfter(a, b) {
    return Boolean(a && b && b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
  }

  let loadOlderQueued = false;
  function maybeLoadOlderSoon() {
    if (loadOlderQueued) return;
    loadOlderQueued = true;
    requestAnimationFrame(() => {
      loadOlderQueued = false;
      if (!activePeerId) return;
      const conv = store.getState().messages[activePeerId];
      if (conv?.hasMore && !conv.loadingOlder && list.scrollHeight <= list.clientHeight + 8) {
        actions.loadOlder(activePeerId);
      }
    });
  }

  return {
    render,
    focusComposer: () => composer.focus(),
    stopTyping: () => composer.stopTyping(),
    isNearBottom,
  };
}
