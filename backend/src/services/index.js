'use strict';

const { createClock } = require('../lib/clock');
const { BUDDY_ID, userRoom } = require('../lib/ids');
const { createConversationRepository } = require('./conversationRepository');
const { createUserService } = require('./userService');
const { createPresenceService } = require('./presenceService');
const { createAiService } = require('./aiService');
const { createChatService } = require('./chatService');

/**
 * Event fan-out to users' private rooms. Bound to the Socket.IO server once it exists, so the
 * services do not depend on the transport.
 */
function createEventBus() {
  /** @type {import('socket.io').Server | null} */
  let io = null;
  return {
    /** @param {import('socket.io').Server} server */
    bind(server) {
      io = server;
    },
    /**
     * Emits to every socket of every listed user (Buddy has no sockets and is skipped).
     * @param {readonly string[]} uids
     * @param {string} event
     * @param {unknown} payload
     */
    emitTo(uids, event, payload) {
      if (!io) return;
      const rooms = [...new Set(uids)].filter((u) => u !== BUDDY_ID).map(userRoom);
      if (rooms.length > 0) io.to(rooms).emit(event, payload);
    },
    /** @param {string} event @param {unknown} payload */
    broadcast(event, payload) {
      io?.emit(event, payload);
    },
  };
}

/**
 * Wires all services from injected dependencies.
 * @param {import('../server').Deps} deps
 */
function createServices(deps) {
  const { config, logger, db, FieldValue, Timestamp, auth, ai } = deps;
  const limits = deps.limits ?? {};
  const clock = createClock();
  /** @type {Set<Promise<unknown>>} fire-and-forget work, awaited on shutdown */
  const pending = new Set();
  /**
   * Runs background work without blocking the caller; failures are logged, never thrown.
   * @param {Promise<unknown>} promise
   * @param {string} what short description for the log
   * @param {Record<string, unknown>} [context] ids only
   */
  function background(promise, what, context = {}) {
    const p = Promise.resolve(promise)
      .catch((err) => {
        logger.error(
          { ...context, err: { name: err?.name, message: err?.message } },
          `${what} failed`,
        );
      })
      .finally(() => pending.delete(p));
    pending.add(p);
    return p;
  }
  const events = createEventBus();
  const repository = createConversationRepository({ db, FieldValue, Timestamp, clock });
  const users = createUserService({
    db,
    auth,
    logger: logger.child({ component: 'users' }),
    cacheTtlMs: config.directoryCacheTtlMs,
    negativeCacheTtlMs: config.userNegativeCacheTtlMs,
  });
  const presence = createPresenceService({ graceMs: limits.presenceGraceMs, clock });
  /** @type {Array<() => void>} */
  const resetHooks = [];
  const aiService = createAiService({
    ai,
    repository,
    events,
    logger: logger.child({ component: 'ai' }),
    timeoutMs: limits.aiTimeoutMs,
    rateLimit: limits.ai,
  });
  const chat = createChatService({
    repository,
    users,
    presence,
    aiService,
    events,
    background,
    logger: logger.child({ component: 'chat' }),
    sendRateLimit: limits.send,
  });

  return {
    clock,
    events,
    repository,
    users,
    presence,
    aiService,
    chat,
    background,
    /** Registers extra state to clear on reset (e.g. the socket layer's limiters). */
    onReset(fn) {
      resetHooks.push(fn);
    },
    /** Clears in-memory state (mock server reset, tests). */
    reset() {
      users.reset();
      presence.reset();
      aiService.reset();
      chat.reset();
      for (const fn of resetHooks) fn();
    },
    /** Aborts AI calls, completes pending offline transitions, waits for background writes. */
    async close() {
      await aiService.close();
      presence.flush();
      while (pending.size > 0) await Promise.allSettled([...pending]);
      chat.close();
    },
  };
}

module.exports = { createServices, createEventBus };
