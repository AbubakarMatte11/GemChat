'use strict';

const crypto = require('node:crypto');

const { BUDDY_ID } = require('../lib/ids');
const { forbidden } = require('../lib/errors');
const { normalizeMessage, normalizeLastMessage } = require('./messageNormalizer');

/**
 * @param {unknown} err
 */
function isAlreadyExists(err) {
  const e = /** @type {any} */ (err);
  return Boolean(
    e && (e.code === 6 || e.code === 'already-exists' || /ALREADY_EXISTS/.test(String(e.message))),
  );
}

/**
 * Deterministic message document id for a client-generated id, so that retries of the same send
 * (same author + clientId) address the same document. Scoped by author so two users' clientIds
 * can never collide; hex so it is always a valid, non-reserved Firestore document id.
 * @param {string} authorId
 * @param {string} clientId
 */
function clientMessageId(authorId, clientId) {
  return crypto.createHash('sha256').update(authorId).update('\0').update(clientId).digest('hex');
}

/** @param {unknown} map @param {string} key */
function numberAt(map, key) {
  if (!map || typeof map !== 'object') return 0;
  const v = /** @type {Record<string, unknown>} */ (map)[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * All Firestore access for conversations and messages. Firestore usage is deliberately limited
 * to doc get/set(merge)/create, one collection query shape per use case and write batches.
 *
 * @param {{
 *   db: any,
 *   FieldValue: { increment(n: number): unknown },
 *   Timestamp: { fromMillis(ms: number): unknown },
 *   clock: ReturnType<typeof import('../lib/clock').createClock>,
 * }} deps
 */
function createConversationRepository({ db, FieldValue, Timestamp, clock }) {
  const chats = () => db.collection('chats');
  const chatRef = (id) => chats().doc(id);
  const messagesOf = (id) => chatRef(id).collection('messages');

  /**
   * Guards against id collisions (a uid containing `_` could make two different pairs map to
   * the same id): an existing conversation must have exactly these participants.
   * @param {Record<string, any> | undefined} data
   * @param {readonly string[]} participants sorted
   */
  function assertParticipants(data, participants) {
    if (!data || !Array.isArray(data.participants)) return;
    const stored = [...data.participants].sort();
    if (stored.length !== participants.length || stored.some((p, i) => p !== participants[i])) {
      throw forbidden('You are not a participant of this conversation');
    }
  }

  /**
   * @param {string} conversationId
   * @param {readonly string[]} participants
   * @returns {Promise<Record<string, any> | null>} the chats/{id} document data, if any
   */
  async function getConversation(conversationId, participants) {
    const snap = await chatRef(conversationId).get();
    const data = snap.exists ? snap.data() : null;
    assertParticipants(data ?? undefined, participants);
    return data;
  }

  /**
   * Stores a message and updates the conversation summary + unread counters in one transaction.
   * Unread counters are incremented for every participant except the author and Buddy.
   *
   * - Monotonic summary: `lastMessage`/`updatedAt` only move forward (a send whose timestamp is
   *   older than the stored `updatedAt`, e.g. from another instance with a skewed clock, still
   *   counts as unread but does not replace the newer preview).
   * - Idempotent per (authorId, clientId): such messages get a deterministic document id and are
   *   written with create(). A retried or concurrent duplicate send finds the stored document
   *   (or loses the create race) and gets that message back with `created: false`, without
   *   touching the summary or unread counters. Messages without a clientId (Buddy) get auto ids.
   * @param {{
   *   conversationId: string, participants: readonly string[], authorId: string,
   *   authorName: string, text: string, type: 'text' | 'ai', clientId: string | null,
   * }} input
   * @returns {Promise<{ message: ReturnType<typeof normalizeMessage>, created: boolean }>}
   */
  async function saveMessage({
    conversationId,
    participants,
    authorId,
    authorName,
    text,
    type,
    clientId,
  }) {
    const messages = messagesOf(conversationId);
    const ref = clientId ? messages.doc(clientMessageId(authorId, clientId)) : messages.doc();
    const summaryRef = chatRef(conversationId);
    try {
      return await db.runTransaction(async (tx) => {
        const chatSnap = await tx.get(summaryRef);
        const chat = chatSnap.exists ? chatSnap.data() : undefined;
        assertParticipants(chat, participants);
        if (clientId) {
          const existing = await tx.get(ref);
          if (existing.exists) {
            return {
              message: normalizeMessage(ref.id, conversationId, existing.data()),
              created: false,
            };
          }
        }
        const createdAt = clock.next();
        const unread = {};
        for (const uid of participants) {
          if (uid !== authorId && uid !== BUDDY_ID) unread[uid] = FieldValue.increment(1);
        }
        const stored = {
          authorId,
          authorName,
          text,
          type,
          clientId,
          timestamp: Timestamp.fromMillis(createdAt),
        };
        const summary = { participants: [...participants], unread };
        if (createdAt >= numberAt(chat, 'updatedAt')) {
          summary.lastMessage = {
            id: ref.id,
            authorId,
            authorName,
            text,
            type,
            clientId,
            createdAt,
          };
          summary.updatedAt = createdAt;
        }
        tx.create(ref, stored);
        tx.set(summaryRef, summary, { merge: true });
        return { message: normalizeMessage(ref.id, conversationId, stored), created: true };
      });
    } catch (err) {
      // Lost a create race against a duplicate committed after our read: nothing of ours was
      // written (transactions are atomic), so answer with the stored message.
      if (!clientId || !isAlreadyExists(err)) throw err;
      const existing = await ref.get();
      if (!existing.exists) throw err;
      return { message: normalizeMessage(ref.id, conversationId, existing.data()), created: false };
    }
  }

  /**
   * The newest `limit` messages older than `before` (ms), returned in ascending order.
   * @param {string} conversationId
   * @param {{ before?: number | null, limit: number }} page
   */
  async function listMessages(conversationId, { before = null, limit }) {
    let query = messagesOf(conversationId);
    if (before !== null) query = query.where('timestamp', '<', Timestamp.fromMillis(before));
    const snap = await query
      .orderBy('timestamp', 'desc')
      .limit(limit + 1)
      .get();
    const docs = snap.docs;
    const hasMore = docs.length > limit;
    const messages = docs
      .slice(0, limit)
      .map((d) => normalizeMessage(d.id, conversationId, d.data()))
      .reverse();
    return { messages, hasMore };
  }

  /**
   * Conversations the user participates in (raw), newest first.
   * @param {string} uid
   */
  async function listConversations(uid) {
    // Sorted in memory: avoids a composite index (array-contains + orderBy) and the number of
    // conversations per user is small.
    const snap = await chats().where('participants', 'array-contains', uid).get();
    return snap.docs
      .map((d) => ({ id: d.id, data: d.data() }))
      .sort((a, b) => numberAt(b.data, 'updatedAt') - numberAt(a.data, 'updatedAt'));
  }

  /**
   * Moves the user's delivery (and optionally read) watermark to now. For a legacy conversation
   * without a chats/{id} document, the document is created from its newest message; when the
   * conversation has no messages at all, nothing is written.
   * @param {string} conversationId
   * @param {readonly string[]} participants
   * @param {string} uid
   * @param {{ read: boolean }} options
   * @returns {Promise<number>} the watermark time (ms)
   */
  async function setWatermarks(conversationId, participants, uid, { read }) {
    const existing = await getConversation(conversationId, participants);
    const at = clock.current();
    const patch = { deliveredAt: { [uid]: at } };
    if (read) {
      patch.readAt = { [uid]: at };
      if (uid !== BUDDY_ID) patch.unread = { [uid]: 0 };
    }
    const ref = chatRef(conversationId);
    if (existing) {
      await ref.set(patch, { merge: true });
      return at;
    }
    const { messages } = await listMessages(conversationId, { limit: 1 });
    const latest = messages[0];
    if (!latest) return at;
    const summary = {
      id: latest.id,
      authorId: latest.authorId,
      authorName: latest.authorName,
      text: latest.text,
      type: latest.type,
      clientId: latest.clientId,
      createdAt: latest.createdAt,
    };
    try {
      // create() fails if a concurrent send created the document meanwhile; then merge instead
      // so the fresher lastMessage written by that send is not overwritten.
      await ref.create({
        participants: [...participants],
        lastMessage: summary,
        updatedAt: latest.createdAt,
        unread: {},
        readAt: {},
        ...patch,
      });
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      await ref.set(patch, { merge: true });
    }
    return at;
  }

  /**
   * Sets the delivery watermark on an already loaded conversation document.
   * @param {string} conversationId
   * @param {string} uid
   */
  async function markDeliveredDirect(conversationId, uid) {
    const at = clock.current();
    await chatRef(conversationId).set({ deliveredAt: { [uid]: at } }, { merge: true });
    return at;
  }

  /**
   * Public `Conversation` view of a chats/{id} document for `uid`.
   * @param {string} uid
   * @param {string} id
   * @param {Record<string, any>} data
   */
  function toConversation(uid, id, data) {
    const participants = Array.isArray(data.participants) ? data.participants : [];
    const peerId = participants.find((p) => p !== uid) ?? uid;
    return {
      id,
      peerId,
      lastMessage: normalizeLastMessage(id, data.lastMessage),
      updatedAt: numberAt(data, 'updatedAt'),
      unreadCount: numberAt(data.unread, uid),
      peerReadAt: numberAt(data.readAt, peerId),
      peerDeliveredAt: numberAt(data.deliveredAt, peerId),
    };
  }

  return {
    getConversation,
    saveMessage,
    listMessages,
    listConversations,
    setWatermarks,
    markDeliveredDirect,
    toConversation,
    numberAt,
  };
}

module.exports = { createConversationRepository, isAlreadyExists, numberAt, clientMessageId };
