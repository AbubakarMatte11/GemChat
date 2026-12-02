'use strict';

const { BUDDY_ID, BUDDY_NAME } = require('../lib/ids');
const { displayName } = require('../lib/validation');

/**
 * Milliseconds from a Firestore Timestamp, Date or number. Returns 0 when unknown.
 * @param {unknown} value
 */
function toMillis(value) {
  if (value && typeof value === 'object') {
    if (typeof (/** @type {any} */ (value).toMillis) === 'function') {
      return /** @type {any} */ (value).toMillis();
    }
    if (value instanceof Date) return value.getTime();
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return 0;
}

/**
 * Resolves the author of a (possibly legacy) message document.
 * Current docs: { authorId, authorName }.
 * Legacy docs: author is { uid, name, email } or the string 'Buddy AI' (any string author was
 * written by the bot, never by a person).
 * @param {Record<string, any>} data
 */
function resolveAuthor(data) {
  if (typeof data.authorId === 'string' && data.authorId) {
    const isBuddy = data.authorId === BUDDY_ID;
    return {
      authorId: data.authorId,
      authorName: isBuddy
        ? BUDDY_NAME
        : typeof data.authorName === 'string' && data.authorName
          ? data.authorName
          : 'Unknown user',
    };
  }
  const { author } = data;
  if (typeof author === 'string') return { authorId: BUDDY_ID, authorName: BUDDY_NAME };
  if (author && typeof author === 'object' && typeof author.uid === 'string' && author.uid) {
    return { authorId: author.uid, authorName: displayName(author.name, author.email) };
  }
  return { authorId: 'unknown', authorName: 'Unknown user' };
}

/**
 * Converts a stored message document (current or legacy shape) into the public `Message`.
 * @param {string} id document id
 * @param {string} conversationId
 * @param {Record<string, any>} data
 */
function normalizeMessage(id, conversationId, data) {
  const { authorId, authorName } = resolveAuthor(data);
  const text =
    typeof data.text === 'string'
      ? data.text
      : typeof data.message === 'string'
        ? data.message
        : '';
  const type =
    data.type === 'ai' || data.type === 'text' ? data.type : authorId === BUDDY_ID ? 'ai' : 'text';
  return {
    id,
    conversationId,
    authorId,
    authorName,
    text,
    type,
    createdAt: toMillis(data.timestamp ?? data.createdAt),
    clientId: typeof data.clientId === 'string' ? data.clientId : null,
  };
}

/**
 * The `lastMessage` summary stored on chats/{id}, as a public Message (or null).
 * @param {string} conversationId
 * @param {unknown} summary
 */
function normalizeLastMessage(conversationId, summary) {
  if (!summary || typeof summary !== 'object') return null;
  const s = /** @type {Record<string, any>} */ (summary);
  if (typeof s.id !== 'string') return null;
  return normalizeMessage(s.id, conversationId, s);
}

module.exports = { normalizeMessage, normalizeLastMessage, toMillis };
