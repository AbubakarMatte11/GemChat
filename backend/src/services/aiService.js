'use strict';

const { BUDDY_ID, BUDDY_NAME } = require('../lib/ids');
const { MAX_TEXT_LENGTH } = require('../lib/validation');
const { createRateLimiter } = require('../lib/rate-limiter');

const CONTEXT_SIZE = 20;
const MENTION = /^@buddy\b/i;

const SYSTEM_INSTRUCTION = [
  `You are ${BUDDY_NAME}, a friendly and helpful AI assistant built into GemChat, a messaging app.`,
  'Messages written by people are prefixed with the sender name, like "Alice: hello".',
  'Never prefix your own reply with a name.',
  'Be concise and conversational: reply like a helpful friend in a chat, usually a few sentences.',
  'Use plain text; avoid Markdown headings and tables.',
  'In a conversation between two people, answer the person who asked you.',
  'You cannot see images, files or anything outside this conversation.',
].join(' ');

const NOTICES = Object.freeze({
  emptyPrompt: 'Type a question after @buddy, for example "@buddy suggest a movie for tonight".',
  rateLimited: 'You are asking Buddy too quickly. Please wait a minute and try again.',
  timeout: 'Buddy took too long to reply. Please try again.',
  failed: 'Buddy could not reply right now. Please try again.',
});

/**
 * Decides whether a message should get a Buddy reply and extracts the prompt.
 * @param {string} peerId the other participant of the conversation
 * @param {string} text trimmed message text
 * @returns {string | null} the prompt (may be empty for a bare "@buddy"), or null for no reply
 */
function parseTrigger(peerId, text) {
  if (peerId === BUDDY_ID) return text;
  if (!MENTION.test(text)) return null;
  return text
    .replace(MENTION, '')
    .replace(/^[\s,:;-]+/, '')
    .trim();
}

/**
 * Builds Gemini `contents` from the conversation history: messages up to and including the
 * trigger, at most the last 20. Buddy messages → role `model`; everything else → role `user`
 * with a "Name: " prefix. For the trigger the prompt replaces the raw text (strips "@buddy").
 * Consecutive messages of the same role become parts of one content (strict alternation), and
 * the conversation always starts with a `user` turn.
 *
 * @param {Array<{ id: string, authorId: string, authorName: string, text: string }>} history ascending
 * @param {{ id: string, authorId: string, authorName: string, text: string }} trigger
 * @param {string} prompt
 */
function buildContext(history, trigger, prompt) {
  const index = history.findIndex((m) => m.id === trigger.id);
  const upToTrigger = index === -1 ? [...history, trigger] : history.slice(0, index + 1);
  const window = upToTrigger.slice(-CONTEXT_SIZE);

  /** @type {Array<{ role: 'user' | 'model', parts: Array<{ text: string }> }>} */
  const contents = [];
  for (const m of window) {
    const role = m.authorId === BUDDY_ID ? 'model' : 'user';
    const body = m.id === trigger.id ? prompt : m.text;
    if (!body) continue;
    const text = role === 'model' ? body : `${m.authorName}: ${body}`;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push({ text });
    else contents.push({ role, parts: [{ text }] });
  }
  while (contents.length > 0 && contents[0].role === 'model') contents.shift();
  return contents;
}

class TimeoutError extends Error {}

/**
 * Generates and stores Buddy replies.
 *
 * @param {{
 *   ai: { generate(req: { systemInstruction: string, contents: any[], signal?: AbortSignal }): Promise<string> },
 *   repository: ReturnType<typeof import('./conversationRepository').createConversationRepository>,
 *   events: { emitTo(uids: readonly string[], event: string, payload: unknown): void },
 *   logger: import('pino').Logger,
 *   timeoutMs?: number,
 *   rateLimit?: { limit: number, windowMs: number },
 * }} deps
 */
function createAiService({
  ai,
  repository,
  events,
  logger,
  timeoutMs = 20_000,
  rateLimit = { limit: 10, windowMs: 60_000 },
}) {
  const limiter = createRateLimiter(rateLimit);
  /** @type {Set<AbortController>} */
  const inflight = new Set();
  /** @type {Set<Promise<void>>} */
  const tasks = new Set();
  let closed = false;

  /** @param {string} uid @param {string} conversationId @param {'info'|'error'} level @param {string} text */
  function notice(uid, conversationId, level, text) {
    events.emitTo([uid], 'notice', { conversationId, level, text });
  }

  /**
   * @param {Promise<string>} promise
   * @param {AbortController} controller
   */
  function withTimeout(promise, controller) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new TimeoutError('AI request timed out'));
      }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * @param {{
   *   conversationId: string,
   *   participants: readonly string[],
   *   requester: { uid: string },
   *   trigger: { id: string, authorId: string, authorName: string, text: string },
   *   prompt: string,
   * }} input
   */
  async function run({ conversationId, participants, requester, trigger, prompt }) {
    const log = logger.child({ conversationId, uid: requester.uid, triggerId: trigger.id });
    if (!prompt) {
      notice(requester.uid, conversationId, 'info', NOTICES.emptyPrompt);
      return;
    }
    if (!limiter.take(requester.uid)) {
      log.info('ai request rate limited');
      notice(requester.uid, conversationId, 'error', NOTICES.rateLimited);
      return;
    }
    const controller = new AbortController();
    inflight.add(controller);
    let typing = true;
    const stopTyping = () => {
      if (!typing) return;
      typing = false;
      events.emitTo(participants, 'typing', { conversationId, userId: BUDDY_ID, isTyping: false });
    };
    events.emitTo(participants, 'typing', { conversationId, userId: BUDDY_ID, isTyping: true });
    const started = Date.now();
    try {
      const { messages } = await repository.listMessages(conversationId, { limit: CONTEXT_SIZE });
      const contents = buildContext(messages, trigger, prompt);
      const raw = await withTimeout(
        ai.generate({ systemInstruction: SYSTEM_INSTRUCTION, contents, signal: controller.signal }),
        controller,
      );
      const text = typeof raw === 'string' ? raw.trim().slice(0, MAX_TEXT_LENGTH) : '';
      if (!text) throw new Error('AI returned an empty reply');
      if (closed) return;
      const { message: reply } = await repository.saveMessage({
        conversationId,
        participants,
        authorId: BUDDY_ID,
        authorName: BUDDY_NAME,
        text,
        type: 'ai',
        clientId: null,
      });
      stopTyping();
      events.emitTo(participants, 'message:new', { message: reply });
      log.info({ messageId: reply.id, ms: Date.now() - started }, 'ai reply stored');
    } catch (err) {
      if (closed) return;
      const timedOut = err instanceof TimeoutError;
      log.warn(
        { err: timedOut ? undefined : { name: err?.name, message: err?.message }, timedOut },
        'ai reply failed',
      );
      notice(requester.uid, conversationId, 'error', timedOut ? NOTICES.timeout : NOTICES.failed);
    } finally {
      inflight.delete(controller);
      stopTyping();
    }
  }

  return {
    /**
     * Starts a reply in the background. Never throws; failures become a `notice`.
     * @param {Parameters<typeof run>[0]} input
     * @returns {Promise<void>} settles when the reply (or notice) has been sent
     */
    respond(input) {
      const task = run(input).catch((err) => {
        logger.error({ err: { name: err?.name, message: err?.message } }, 'ai task crashed');
      });
      tasks.add(task);
      task.finally(() => tasks.delete(task));
      return task;
    },
    /** Waits for all running replies (tests). */
    async idle() {
      while (tasks.size > 0) await Promise.allSettled([...tasks]);
    },
    reset() {
      limiter.reset();
    },
    /** Aborts in-flight requests (graceful shutdown). */
    async close() {
      closed = true;
      for (const c of inflight) c.abort();
      await Promise.allSettled([...tasks]);
      limiter.close();
    },
  };
}

module.exports = { createAiService, parseTrigger, buildContext, SYSTEM_INSTRUCTION, NOTICES };
