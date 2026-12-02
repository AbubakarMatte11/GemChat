'use strict';

const { BUDDY_ID, BUDDY_NAME, conversationId, participantsOf } = require('../lib/ids');
const { badRequest, notFound, rateLimited } = require('../lib/errors');
const {
  parseUserId,
  parseMessageText,
  parseClientId,
  parsePageQuery,
} = require('../lib/validation');
const { createRateLimiter } = require('../lib/rate-limiter');
const { parseTrigger } = require('./aiService');

const BUDDY_CONTACT = Object.freeze({
  uid: BUDDY_ID,
  name: BUDDY_NAME,
  email: null,
  picture: null,
  online: true,
  lastSeen: null,
  isBot: true,
});

/**
 * Use cases shared by the REST and Socket.IO layers. Identity always comes from the verified
 * token (`user`), never from client payloads.
 *
 * @param {{
 *   repository: ReturnType<typeof import('./conversationRepository').createConversationRepository>,
 *   users: ReturnType<typeof import('./userService').createUserService>,
 *   presence: ReturnType<typeof import('./presenceService').createPresenceService>,
 *   aiService: ReturnType<typeof import('./aiService').createAiService>,
 *   events: { emitTo(uids: readonly string[], event: string, payload: unknown): void },
 *   background: (promise: Promise<unknown>, what: string, context?: Record<string, unknown>) => Promise<unknown>,
 *   logger: import('pino').Logger,
 *   sendRateLimit?: { limit: number, windowMs: number },
 * }} deps
 */
function createChatService({
  repository,
  users,
  presence,
  aiService,
  events,
  background,
  logger,
  sendRateLimit = { limit: 30, windowMs: 10_000 },
}) {
  const sendLimiter = createRateLimiter(sendRateLimit);

  /**
   * Validates a peer id for the caller: well-formed, not the caller, and Buddy or an existing
   * user. Returns the conversation the two of them share.
   *
   * With `allowFormerPeer`, a peer that no longer exists in Auth (deleted/disabled) is still
   * accepted when both users are participants of an existing conversation, so its history can be
   * read and its unread count cleared. Sending to such a peer is never allowed.
   * @param {string} uid caller
   * @param {unknown} rawPeerId
   * @param {{ allowFormerPeer?: boolean }} [options]
   */
  async function resolvePeer(uid, rawPeerId, { allowFormerPeer = false } = {}) {
    const peerId = parseUserId(rawPeerId, 'peerId');
    if (peerId === uid) throw badRequest('You cannot start a conversation with yourself');
    const resolved = {
      peerId,
      conversationId: conversationId(uid, peerId),
      participants: participantsOf(uid, peerId),
    };
    if (peerId === BUDDY_ID || (await users.exists(peerId))) return resolved;
    if (allowFormerPeer) {
      const existing = await repository.getConversation(
        resolved.conversationId,
        resolved.participants,
      );
      if (existing && Array.isArray(existing.participants)) return resolved;
    }
    throw notFound('User not found');
  }

  /** @param {string} uid */
  async function listContacts(uid) {
    const directory = await users.getDirectory();
    const contacts = [];
    for (const entry of directory.values()) {
      if (entry.uid === uid) continue;
      const online = presence.isOnline(entry.uid);
      contacts.push({
        uid: entry.uid,
        name: entry.name,
        email: entry.email,
        picture: entry.picture,
        online,
        lastSeen: online ? null : (presence.lastSeen(entry.uid) ?? entry.lastSeen ?? null),
        isBot: false,
      });
    }
    contacts.sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || (a.uid < b.uid ? -1 : 1),
    );
    return [{ ...BUDDY_CONTACT }, ...contacts];
  }

  /** @param {string} uid */
  async function listConversations(uid) {
    const rows = await repository.listConversations(uid);
    return rows.map(({ id, data }) => repository.toConversation(uid, id, data));
  }

  /**
   * @param {string} uid
   * @param {unknown} rawPeerId
   * @param {{ before?: unknown, limit?: unknown }} query
   */
  async function getMessages(uid, rawPeerId, query) {
    const page = parsePageQuery(query);
    const {
      peerId,
      conversationId: id,
      participants,
    } = await resolvePeer(uid, rawPeerId, {
      allowFormerPeer: true,
    });
    const conversation = await repository.getConversation(id, participants);
    const { messages, hasMore } = await repository.listMessages(id, page);
    return {
      messages,
      hasMore,
      peerReadAt: repository.numberAt(conversation?.readAt, peerId),
      peerDeliveredAt: repository.numberAt(conversation?.deliveredAt, peerId),
    };
  }

  /**
   * @param {{ uid: string, name: string }} user
   * @param {Record<string, unknown>} payload
   */
  async function sendMessage(user, payload) {
    const text = parseMessageText(payload.text);
    const clientId = parseClientId(payload.clientId);
    if (!sendLimiter.take(user.uid)) throw rateLimited('You are sending messages too quickly');
    const {
      peerId,
      conversationId: id,
      participants,
    } = await resolvePeer(user.uid, payload.peerId);

    const { message, created } = await repository.saveMessage({
      conversationId: id,
      participants,
      authorId: user.uid,
      authorName: user.name,
      text,
      type: 'text',
      clientId,
    });
    if (!created) {
      // Retry of a send that was already stored (e.g. its ack was lost): answer with the stored
      // message only. No second message:new, unread bump, receipt or Buddy reply.
      logger.info({ uid: user.uid, conversationId: id, messageId: message.id }, 'duplicate send');
      return message;
    }
    events.emitTo(participants, 'message:new', { message });
    logger.info({ uid: user.uid, conversationId: id, messageId: message.id }, 'message sent');

    if (peerId === BUDDY_ID) {
      // Buddy "receives" and "reads" every message immediately.
      background(
        repository.setWatermarks(id, participants, BUDDY_ID, { read: true }).then((at) => {
          events.emitTo(participants, 'receipt:update', {
            conversationId: id,
            userId: BUDDY_ID,
            type: 'read',
            at,
          });
        }),
        'buddy watermark',
        { conversationId: id },
      );
    }

    const prompt = parseTrigger(peerId, text);
    if (prompt !== null) {
      void aiService.respond({
        conversationId: id,
        participants,
        requester: { uid: user.uid },
        trigger: message,
        prompt,
      });
    }
    return message;
  }

  /**
   * Moves the caller's watermark and tells both participants.
   * @param {string} uid
   * @param {unknown} rawPeerId
   * @param {'read' | 'delivered'} type
   */
  async function acknowledge(uid, rawPeerId, type) {
    const { conversationId: id, participants } = await resolvePeer(uid, rawPeerId, {
      allowFormerPeer: true,
    });
    const at = await repository.setWatermarks(id, participants, uid, { read: type === 'read' });
    events.emitTo(participants, 'receipt:update', { conversationId: id, userId: uid, type, at });
    return at;
  }

  /**
   * On connect: everything sent to the user while they were away is now delivered.
   * @param {string} uid
   */
  async function deliverPending(uid) {
    const rows = await repository.listConversations(uid);
    await Promise.all(
      rows.map(async ({ id, data }) => {
        const last = data.lastMessage;
        if (!last || typeof last !== 'object' || last.authorId === uid) return;
        const createdAt = repository.numberAt(last, 'createdAt');
        if (createdAt <= repository.numberAt(data.deliveredAt, uid)) return;
        const at = await repository.markDeliveredDirect(id, uid);
        events.emitTo(data.participants, 'receipt:update', {
          conversationId: id,
          userId: uid,
          type: 'delivered',
          at,
        });
      }),
    );
  }

  return {
    resolvePeer,
    listContacts,
    listConversations,
    getMessages,
    sendMessage,
    markRead: (uid, peerId) => acknowledge(uid, peerId, 'read'),
    markDelivered: (uid, peerId) => acknowledge(uid, peerId, 'delivered'),
    deliverPending,
    reset() {
      sendLimiter.reset();
    },
    close() {
      sendLimiter.close();
    },
  };
}

module.exports = { createChatService, BUDDY_CONTACT };
