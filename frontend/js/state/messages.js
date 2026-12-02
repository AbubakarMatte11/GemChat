/**
 * Pure message helpers: ids, ordering, de-duplication, receipt status and the timeline
 * (date separators + grouping). No DOM access.
 */

import { dayNumber, formatDateSeparator } from '../ui/format.js';

export const BUDDY_ID = 'buddy-ai';
export const MAX_MESSAGE_LENGTH = 4000;
/** Consecutive messages by the same author closer than this are visually grouped. */
export const GROUP_WINDOW_MS = 5 * 60 * 1000;

/** Conversation id = both participant ids sorted and joined with "_" (see ARCHITECTURE.md). */
export function conversationIdFor(a, b) {
  return [a, b].sort().join('_');
}

/** Derive the peer id from a conversation id, or null if `myId` is not a participant. */
export function peerIdFromConversationId(conversationId, myId) {
  if (!conversationId || !myId) return null;
  if (conversationId.startsWith(`${myId}_`)) return conversationId.slice(myId.length + 1) || null;
  if (conversationId.endsWith(`_${myId}`))
    return conversationId.slice(0, -(myId.length + 1)) || null;
  return null;
}

/**
 * Stable key for a message across its optimistic → confirmed lifecycle. clientIds are chosen
 * by clients (a peer could copy mine from `message:new`), so they are scoped by author.
 */
export function messageKey(message) {
  return message.clientId ? `c:${message.authorId}:${message.clientId}` : `i:${message.id}`;
}

/** Same client-generated message: equal clientId *and* author. */
export function sameClientMessage(a, b) {
  return Boolean(a?.clientId && a.clientId === b?.clientId && a.authorId === b?.authorId);
}

/** 'me' | 'ai' | 'peer' */
export function authorKind(message, myId) {
  if (message.authorId === myId) return 'me';
  if (message.type === 'ai' || message.authorId === BUDDY_ID) return 'ai';
  return 'peer';
}

/**
 * Delivery status of one of my messages, from the peer's watermarks.
 * Local states (pending/failed) win; watermarks only ever move forward, so status never
 * downgrades.
 * @returns {'pending'|'failed'|'sent'|'delivered'|'read'}
 */
export function computeStatus(message, watermarks) {
  if (message.localStatus === 'pending' || message.localStatus === 'failed') {
    return message.localStatus;
  }
  if (!message.id) return 'pending';
  const readAt = watermarks?.peerReadAt ?? 0;
  const deliveredAt = Math.max(watermarks?.peerDeliveredAt ?? 0, readAt);
  if (readAt && message.createdAt <= readAt) return 'read';
  if (deliveredAt && message.createdAt <= deliveredAt) return 'delivered';
  return 'sent';
}

/** Index of a message matching `msg` by server id or (same author) clientId, else -1. */
export function findMessageIndex(items, msg) {
  if (msg.id) {
    const byId = items.findIndex((m) => m.id === msg.id);
    if (byId >= 0) return byId;
  }
  if (msg.clientId) return items.findIndex((m) => sameClientMessage(m, msg));
  return -1;
}

/** Insert keeping ascending createdAt order (stable for equal timestamps). */
export function insertSorted(items, msg) {
  let i = items.length;
  while (i > 0 && items[i - 1].createdAt > msg.createdAt) i--;
  const next = items.slice();
  next.splice(i, 0, msg);
  return next;
}

/**
 * Insert or reconcile a message. Server copies (with an `id`) replace optimistic ones
 * (matched by clientId) and drop the local status; a late local update never overrides a
 * confirmed message.
 * @returns {{ items: any[], isNew: boolean }}
 */
export function upsertMessage(items, msg) {
  const idx = findMessageIndex(items, msg);
  if (idx < 0) return { items: insertSorted(items, msg), isNew: true };
  const existing = items[idx];
  if (existing.id && !msg.id) return { items, isNew: false };
  let merged;
  if (msg.id) {
    merged = { ...msg };
    delete merged.localStatus;
  } else merged = { ...existing, ...msg };
  const rest = items.slice(0, idx).concat(items.slice(idx + 1));
  return { items: insertSorted(rest, merged), isNew: false };
}

/** Upsert many messages. */
export function mergeMessages(items, incoming) {
  let next = items;
  for (const msg of incoming) next = upsertMessage(next, msg).items;
  return next;
}

/**
 * Replace a cached list with a fresh newest page while keeping what the page cannot know
 * about: local (unsent) messages and anything newer than the page.
 */
export function replaceWithNewestPage(items, page) {
  const newest = page.length ? page[page.length - 1].createdAt : -Infinity;
  const keep = items.filter((m) => !m.id || m.createdAt > newest);
  return mergeMessages(page.slice(), keep);
}

/**
 * Where the "N unread messages" divider goes: the earliest of the last `count` messages not
 * written by me, counting back from the message with key `endKey` (the newest one when the chat
 * was opened, so messages arriving later don't move the divider; default: the last item).
 * `complete` is false when fewer than `count` such messages are loaded: `key` is then the
 * earliest loaded one, and should be looked up again once older messages arrive.
 * Null when there is nothing to mark.
 * @param {Array<{ authorId: string, id?: string, clientId?: string | null }>} items ascending
 * @param {string | undefined} myId
 * @param {number} count
 * @param {string | null} [endKey]
 * @returns {{ key: string, complete: boolean } | null}
 */
export function findFirstUnread(items, myId, count, endKey = null) {
  if (!(count > 0)) return null;
  let end = items.length - 1;
  if (endKey !== null) {
    end = items.findIndex((m) => messageKey(m) === endKey);
    if (end < 0) return null;
  }
  let found = null;
  let seen = 0;
  for (let i = end; i >= 0 && seen < count; i -= 1) {
    if (items[i].authorId === myId) continue;
    found = items[i];
    seen += 1;
  }
  return found ? { key: messageKey(found), complete: seen === count } : null;
}

/** "1 unread message" / "N unread messages". */
export function unreadLabel(count) {
  return count === 1 ? '1 unread message' : `${count} unread messages`;
}

/**
 * Build the render list: date separators, the "N unread messages" divider (`unread`) and
 * messages with grouping flags.
 * @param {any[]} items ascending messages
 * @param {{ myId: string, watermarks?: any, isBuddyChat?: boolean, now?: number, locale?: string, timeZone?: string, unread?: { key: string, count: number } | null }} opts
 */
export function buildTimeline(items, opts) {
  const { myId, watermarks, isBuddyChat = false, locale, timeZone } = opts;
  /** @type {{ key: string, count: number } | null} divider before the message with this key */
  const unread = opts.unread ?? null;
  const now = opts.now ?? Date.now();
  const out = [];
  let lastDay = null;
  const days = items.map((m) => dayNumber(m.createdAt, timeZone));
  const sameGroup = (a, b, dayA, dayB) =>
    a &&
    b &&
    a.authorId === b.authorId &&
    dayA === dayB &&
    Math.abs(b.createdAt - a.createdAt) <= GROUP_WINDOW_MS;

  items.forEach((message, i) => {
    const day = days[i];
    if (day !== lastDay) {
      out.push({
        kind: 'date',
        key: `d:${day}`,
        label: formatDateSeparator(message.createdAt, now, { locale, timeZone }),
      });
      lastDay = day;
    }
    const prev = items[i - 1];
    const nextMsg = items[i + 1];
    const author = authorKind(message, myId);
    const key = messageKey(message);
    const isFirstUnread = unread !== null && key === unread.key;
    if (isFirstUnread) {
      out.push({ kind: 'unread', key: 'unread', label: unreadLabel(unread.count) });
    }
    // The divider splits bubble groups.
    const groupStart = isFirstUnread || !sameGroup(prev, message, days[i - 1], day);
    const groupEnd =
      (unread !== null && nextMsg !== undefined && messageKey(nextMsg) === unread.key) ||
      !sameGroup(message, nextMsg, day, days[i + 1]);
    out.push({
      kind: 'message',
      key,
      message,
      author,
      status: author === 'me' ? computeStatus(message, watermarks) : null,
      groupStart,
      groupEnd,
      showAuthor: author === 'ai' && groupStart && !isBuddyChat,
    });
  });
  return out;
}

/** Validate composer text the same way the server does. */
export function normaliseOutgoingText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return { ok: false, reason: 'empty', text: '' };
  if (trimmed.length > MAX_MESSAGE_LENGTH) return { ok: false, reason: 'too_long', text: trimmed };
  return { ok: true, text: trimmed };
}

/** "@buddy …" (case-insensitive, word boundary) — mirrors the server rule. */
export function mentionsBuddy(text) {
  return /^\s*@buddy\b/i.test(String(text ?? ''));
}
