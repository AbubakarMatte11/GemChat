import { byTestId, h, setHidden, setText } from './dom.js';
import { createAvatar } from './avatar.js';
import { icon } from './icons.js';
import { badgeText, formatListTimestamp, truncate } from './format.js';
import { toPlainText } from './markdown.js';
import { BUDDY_ID, computeStatus } from '../state/messages.js';
import { filterSidebarItems, selectSidebarItems } from '../state/store.js';

const STATUS_LABELS = {
  pending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Not sent',
};

/** Small status icon used in previews and bubbles. */
export function statusIcon(status, size = 16) {
  const name =
    status === 'pending'
      ? 'clock'
      : status === 'failed'
        ? 'alert'
        : status === 'sent'
          ? 'check'
          : 'checkCheck';
  return icon(name, { size });
}

export function statusLabel(status) {
  return STATUS_LABELS[status] || '';
}

/** Preview line for a sidebar row. */
function previewFor(item, myId) {
  const { conversation, contact, isTyping } = item;
  if (isTyping) return { text: 'typing…', typing: true, status: null };
  const last = conversation?.lastMessage;
  if (!last) {
    return {
      text:
        contact.uid === BUDDY_ID || contact.isBot
          ? 'Your AI assistant — ask me anything'
          : 'Start a conversation',
      empty: true,
      status: null,
    };
  }
  const body = last.type === 'ai' ? toPlainText(last.text) : last.text;
  let prefix = '';
  if (last.authorId === myId) prefix = 'You: ';
  else if ((last.type === 'ai' || last.authorId === BUDDY_ID) && contact.uid !== BUDDY_ID)
    prefix = 'Buddy: ';
  return {
    text: prefix + truncate(body, 90),
    status: last.authorId === myId ? computeStatus(last, conversation) : null,
  };
}

/**
 * Sidebar: current user, search, and the contact/conversation list.
 * @param {{ root: HTMLElement, store: any, onSelect: (peerId: string) => void, onRetry: () => void, onOpenProfile: (trigger: HTMLElement) => void }} deps
 */
export function createSidebar({ root, store, onSelect, onRetry, onOpenProfile }) {
  const profileButton = byTestId(root, 'open-profile');
  const meAvatar = root.querySelector('#me-avatar');
  const meName = byTestId(root, 'current-user-name');
  const searchInput = /** @type {HTMLInputElement} */ (byTestId(root, 'search-input'));
  const searchClear = byTestId(root, 'search-clear');
  const list = byTestId(root, 'contact-list');
  const empty = byTestId(root, 'contacts-empty');
  const emptyText = /** @type {HTMLElement} */ (empty.querySelector('.state__text'));
  const error = byTestId(root, 'contacts-error');
  const retry = byTestId(root, 'contacts-retry');

  /** @type {Map<string, { li: HTMLLIElement, button: HTMLButtonElement, refs: any, sig: string }>} */
  const rows = new Map();
  let renderedMe = null;
  let skeleton = false;

  profileButton.addEventListener('click', () => onOpenProfile(profileButton));
  retry.addEventListener('click', () => onRetry());

  searchInput.addEventListener('input', () => {
    store.dispatch({ type: 'search/changed', query: searchInput.value });
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.preventDefault();
      clearSearch();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      list.querySelector('button')?.focus();
    } else if (event.key === 'Enter') {
      const first = /** @type {HTMLButtonElement | null} */ (list.querySelector('button'));
      if (first && searchInput.value.trim()) {
        event.preventDefault();
        first.click();
      }
    }
  });
  searchClear.addEventListener('click', () => {
    clearSearch();
    searchInput.focus();
  });

  function clearSearch() {
    searchInput.value = '';
    store.dispatch({ type: 'search/changed', query: '' });
  }

  // Arrow-key navigation between rows (roving through buttons).
  list.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...list.querySelectorAll('button[data-testid="contact-item"]')];
    const index = buttons.indexOf(/** @type {any} */ (document.activeElement));
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) {
      searchInput.focus();
      return;
    }
    const next =
      event.key === 'ArrowDown'
        ? Math.min(buttons.length - 1, index + 1)
        : event.key === 'ArrowUp'
          ? index - 1
          : event.key === 'Home'
            ? 0
            : buttons.length - 1;
    /** @type {HTMLElement} */ (buttons[next]).focus();
  });

  function renderMe(me) {
    if (!me || me === renderedMe) return;
    renderedMe = me;
    meAvatar.replaceChildren(createAvatar(me, { size: 'md' }));
    setText(meName, me.name || me.email || 'You');
  }

  function createRow(peerId) {
    const avatarSlot = h('span', { class: 'contact__avatar' });
    const dot = h('span', {
      class: 'presence-dot',
      'data-testid': 'presence-dot',
      'data-online': 'false',
    });
    const name = h('span', { class: 'contact__name', 'data-testid': 'contact-name' });
    const chip = h('span', { class: 'ai-chip', hidden: true }, 'AI');
    const time = h('span', { class: 'contact__time' });
    const status = h('span', { class: 'contact__status', hidden: true });
    const preview = h('span', { class: 'contact__preview', 'data-testid': 'contact-preview' });
    const badgeSlot = h('span', { class: 'contact__badge-slot', 'aria-hidden': 'true' });
    // Screen-reader-only context; the visible text itself names the button.
    const srExtra = h('span', { class: 'sr-only' });
    const button = /** @type {HTMLButtonElement} */ (
      h(
        'button',
        { type: 'button', class: 'contact', 'data-testid': 'contact-item', 'data-peer-id': peerId },
        h('span', { class: 'contact__avatar-wrap' }, avatarSlot, dot),
        h(
          'span',
          { class: 'contact__body' },
          h(
            'span',
            { class: 'contact__row' },
            h('span', { class: 'contact__title' }, name, chip),
            time,
          ),
          h(
            'span',
            { class: 'contact__row' },
            h('span', { class: 'contact__line' }, status, preview),
            badgeSlot,
          ),
          srExtra,
        ),
      )
    );
    button.addEventListener('click', () => onSelect(peerId));
    const li = /** @type {HTMLLIElement} */ (h('li', { class: 'contact-list__item' }, button));
    return {
      li,
      button,
      refs: { avatarSlot, dot, name, chip, time, status, preview, badgeSlot, srExtra },
      sig: '',
      avatarSig: '',
    };
  }

  function updateRow(row, item, state, now) {
    const { contact, conversation } = item;
    const myId = state.me?.uid;
    const isBuddy = contact.uid === BUDDY_ID || contact.isBot;
    const online = isBuddy || Boolean(contact.online);
    const preview = previewFor(item, myId);
    const unread = conversation?.unreadCount || 0;
    const active = state.activePeerId === contact.uid;
    const last = conversation?.lastMessage;
    const time = last ? formatListTimestamp(last.createdAt, now) : '';

    const avatarSig = `${contact.uid}|${contact.name}|${contact.picture || ''}`;
    if (row.avatarSig !== avatarSig) {
      row.avatarSig = avatarSig;
      row.refs.avatarSlot.replaceChildren(createAvatar(contact, { size: 'md' }));
    }
    const sig = JSON.stringify([contact.name, online, preview, unread, active, time, isBuddy]);
    if (row.sig === sig) return;
    row.sig = sig;

    const { dot, name, chip, status, badgeSlot } = row.refs;
    dot.dataset.online = String(online);
    setText(name, contact.name || contact.email || 'Unknown');
    setHidden(chip, !isBuddy);
    setText(row.refs.time, time);
    row.refs.time.classList.toggle('contact__time--unread', unread > 0);

    setText(row.refs.preview, preview.text);
    row.refs.preview.classList.toggle('contact__preview--typing', Boolean(preview.typing));
    row.refs.preview.classList.toggle('contact__preview--empty', Boolean(preview.empty));
    if (preview.status) {
      status.replaceChildren(statusIcon(preview.status, 16));
      status.dataset.status = preview.status;
      setHidden(status, false);
    } else setHidden(status, true);

    const existingBadge = badgeSlot.firstElementChild;
    if (unread > 0) {
      const text = badgeText(unread);
      if (existingBadge) setText(existingBadge, text);
      else
        badgeSlot.appendChild(h('span', { class: 'badge', 'data-testid': 'unread-badge' }, text));
    } else if (existingBadge) existingBadge.remove();

    if (active) row.button.setAttribute('aria-current', 'true');
    else row.button.removeAttribute('aria-current');
    row.button.classList.toggle('contact--unread', unread > 0);

    const extra = [];
    if (!isBuddy && online) extra.push('online');
    if (unread > 0) extra.push(`${unread} unread ${unread === 1 ? 'message' : 'messages'}`);
    setText(row.refs.srExtra, extra.length ? `, ${extra.join(', ')}` : '');
  }

  function renderSkeleton() {
    if (skeleton) return;
    skeleton = true;
    for (const row of rows.values()) row.li.remove();
    rows.clear();
    list.replaceChildren(
      ...Array.from({ length: 7 }, () =>
        h(
          'li',
          { class: 'contact-skeleton', 'aria-hidden': 'true' },
          h('span', { class: 'skeleton skeleton--circle' }),
          h(
            'span',
            { class: 'contact-skeleton__lines' },
            h('span', { class: 'skeleton skeleton--line' }),
            h('span', { class: 'skeleton skeleton--line skeleton--short' }),
          ),
        ),
      ),
    );
    list.setAttribute('aria-busy', 'true');
  }

  function render(state, { force = false } = {}) {
    renderMe(state.me);
    if (searchInput.value !== state.search) searchInput.value = state.search;
    setHidden(searchClear, !state.search);

    const hasContacts = Object.keys(state.contacts).length > 0;
    if (!hasContacts && (state.contactsStatus === 'loading' || state.contactsStatus === 'idle')) {
      renderSkeleton();
      setHidden(error, true);
      setHidden(empty, true);
      return;
    }
    if (skeleton) {
      skeleton = false;
      list.replaceChildren();
      list.removeAttribute('aria-busy');
    }
    setHidden(error, !(state.contactsStatus === 'error' && !hasContacts));

    const items = filterSidebarItems(selectSidebarItems(state), state.search);
    const now = Date.now();
    const showEmpty = items.length === 0 && (hasContacts || state.contactsStatus === 'ready');
    setHidden(empty, !showEmpty);
    if (showEmpty) {
      setText(
        emptyText,
        state.search.trim()
          ? `No contacts match “${state.search.trim()}”.`
          : 'Nobody else has joined yet. Invite a friend!',
      );
      empty.querySelector('.state__title').textContent = state.search.trim()
        ? 'No results'
        : 'No contacts yet';
    }

    // Keyed reconciliation: keep buttons (and focus) stable, only move rows when order changes.
    const focused = document.activeElement;
    const seen = new Set();
    let prev = null;
    for (const item of items) {
      let row = rows.get(item.peerId);
      if (!row) {
        row = createRow(item.peerId);
        rows.set(item.peerId, row);
      }
      if (force) row.sig = '';
      updateRow(row, item, state, now);
      seen.add(item.peerId);
      const expected = prev ? prev.nextSibling : list.firstChild;
      if (expected !== row.li) list.insertBefore(row.li, expected);
      prev = row.li;
    }
    for (const [peerId, row] of rows) {
      if (!seen.has(peerId)) {
        row.li.remove();
        rows.delete(peerId);
      }
    }
    if (
      focused instanceof HTMLElement &&
      focused !== document.activeElement &&
      focused.isConnected
    ) {
      focused.focus({ preventScroll: true });
    }
  }

  /** Scroll the active row into view (e.g. after keyboard navigation or on load). */
  function revealActive(peerId) {
    rows.get(peerId)?.li.scrollIntoView({ block: 'nearest' });
  }

  return { render, revealActive, focusSearch: () => searchInput.focus() };
}
