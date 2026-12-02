'use strict';

const { Server } = require('socket.io');

const { AppError, rateLimited, toPublicError } = require('./lib/errors');
const { BUDDY_ID, userRoom, conversationId } = require('./lib/ids');
const { requireObject } = require('./lib/validation');
const { createRateLimiter } = require('./lib/rate-limiter');
const { createKeyedThrottle } = require('./lib/throttle');
const { authenticate } = require('./http/auth');
const { createOriginCheck, corsOptions } = require('./http/cors');

const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Client IP of a handshake with Express-like "trust proxy" semantics: with N trusted proxy
 * hops, the address N entries from the right of [X-Forwarded-For..., remote address]. The
 * left-most X-Forwarded-For entry is client-controlled and is never trusted blindly.
 * @param {import('socket.io').Socket['handshake']} handshake
 * @param {number} trustProxy
 */
function clientIp(handshake, trustProxy) {
  const remote = handshake.address;
  if (!trustProxy) return remote;
  const header = handshake.headers['x-forwarded-for'];
  const forwarded = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const chain = [...forwarded, remote];
  return chain[Math.max(0, chain.length - 1 - trustProxy)];
}

/**
 * Attaches the Socket.IO server: token auth on handshake, connection limits, private per-user
 * rooms, event handlers with validated payloads and `{ ok, data } | { ok: false, error }` acks.
 *
 * Handshake `connect_error` messages: `unauthorized` (bad/missing/expired token),
 * `unavailable` (token could not be verified right now, retry), `rate_limited` (too many
 * connections), `internal`.
 *
 * @param {import('node:http').Server} httpServer
 * @param {{
 *   config: import('./config').Config,
 *   logger: import('pino').Logger,
 *   auth: import('./server').Deps['auth'],
 *   services: ReturnType<typeof import('./services').createServices>,
 *   limits?: import('./server').Deps['limits'],
 * }} deps
 */
function attachSocket(httpServer, { config, logger, auth, services, limits = {} }) {
  const log = logger.child({ component: 'socket' });
  const { chat, presence, users, events, background } = services;
  const isAllowedOrigin = createOriginCheck(config);

  const io = new Server(httpServer, {
    cors: corsOptions(isAllowedOrigin),
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    allowRequest: (req, callback) => callback(null, isAllowedOrigin(req.headers.origin)),
  });
  events.bind(io);

  const handshakesPerIp = createRateLimiter(
    limits.handshakesPerIp ?? { limit: 60, windowMs: 60_000 },
  );
  const connectionsPerUser = createRateLimiter(
    limits.connectionsPerUser ?? { limit: 10, windowMs: 10_000 },
  );
  const maxSocketsPerUser = limits.maxSocketsPerUser ?? 10;
  // read/delivered share one budget; typing (frequent, cheap) has its own.
  const eventLimiter = createRateLimiter(limits.events ?? { limit: 60, windowMs: 10_000 });
  const typingLimiter = createRateLimiter(limits.typing ?? { limit: 30, windowMs: 10_000 });
  // Profile upsert + pending deliveries run at most once per window per user on reconnect storms.
  const connectWork = createKeyedThrottle({ windowMs: limits.connectWorkWindowMs ?? 5_000 });
  // Revoked sessions / disabled users: checked on every handshake (otherwise a disconnected
  // client would reconnect straight away with its cached, still unexpired token) and then
  // periodically on each open socket. 0 turns both off.
  const revocationCheckMs = limits.revocationCheckMs ?? config.revocationCheckMs;
  const checkRevoked = revocationCheckMs > 0;

  services.onReset(() => {
    handshakesPerIp.reset();
    connectionsPerUser.reset();
    eventLimiter.reset();
    typingLimiter.reset();
    connectWork.reset();
  });

  io.use(async (socket, next) => {
    try {
      if (!handshakesPerIp.take(clientIp(socket.handshake, config.trustProxy))) {
        throw rateLimited('Too many connection attempts');
      }
      const token = socket.handshake.auth && socket.handshake.auth.token;
      const { user, exp } = await authenticate(auth, token, { checkRevoked });
      if (!connectionsPerUser.take(user.uid)) throw rateLimited('Too many connections');
      if (presence.socketCount(user.uid) >= maxSocketsPerUser) {
        throw rateLimited('Too many open connections');
      }
      socket.data.user = user;
      socket.data.exp = exp;
      next();
    } catch (err) {
      if (err instanceof AppError) {
        if (err.code === 'rate_limited') log.info('handshake rate limited');
        if (err.code === 'unavailable') log.warn('handshake: token verification unavailable');
        next(new Error(err.code));
      } else {
        log.error({ err: { name: err?.name, message: err?.message } }, 'handshake failed');
        next(new Error('internal'));
      }
    }
  });

  io.on('connection', (socket) => {
    /** @type {{ uid: string, name: string, email: string | null, picture: string | null }} */
    const user = socket.data.user;
    const slog = log.child({ uid: user.uid, sid: socket.id });
    /** peers this socket told "isTyping: true" and has not cleared yet */
    const typingTo = new Set();

    socket.join(userRoom(user.uid));
    slog.debug('connected');

    // Sockets are authenticated once; disconnect when the ID token expires. The server-side
    // disconnect ("io server disconnect") makes the client reconnect with a fresh token.
    /** @type {NodeJS.Timeout | null} */
    let expiryTimer = null;
    if (typeof socket.data.exp === 'number') {
      const delay = socket.data.exp * 1000 - Date.now();
      if (delay <= 0) {
        socket.disconnect(true);
        return;
      }
      expiryTimer = setTimeout(
        () => {
          slog.debug('token expired, disconnecting');
          socket.disconnect(true);
        },
        Math.min(delay, MAX_TIMER_MS),
      );
      expiryTimer.unref();
    }

    // Re-verify the handshake token with checkRevoked. Only a definite "unauthorized" (revoked
    // session, disabled user) disconnects; if Auth is unreachable the socket stays up and the
    // next tick retries, so an outage never drops every user at once.
    /** @type {NodeJS.Timeout | null} */
    let revocationTimer = null;
    if (checkRevoked) {
      let checking = false;
      revocationTimer = setInterval(
        async () => {
          if (checking || !socket.connected) return;
          checking = true;
          try {
            await authenticate(auth, socket.handshake.auth?.token, { checkRevoked: true });
          } catch (err) {
            if (err instanceof AppError && err.code === 'unauthorized') {
              slog.info('session revoked or user disabled, disconnecting');
              socket.disconnect(true);
            } else {
              slog.warn(
                { err: { code: err?.code, message: err?.message } },
                'revocation check failed',
              );
            }
          } finally {
            checking = false;
          }
        },
        Math.min(revocationCheckMs, MAX_TIMER_MS),
      );
      revocationTimer.unref();
    }

    /**
     * Registers a handler that validates the payload, maps errors to the ack shape and never
     * lets an exception escape.
     * @param {string} event
     * @param {(payload: Record<string, unknown>) => Promise<unknown>} handler
     * @param {{ limited?: boolean }} [options]
     */
    function handle(event, handler, { limited = true } = {}) {
      socket.on(event, async (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        try {
          if (limited && !eventLimiter.take(user.uid)) throw rateLimited();
          const data = await handler(requireObject(payload));
          reply({ ok: true, data });
        } catch (err) {
          if (!(err instanceof AppError)) {
            slog.error({ event, err: { name: err?.name, message: err?.message } }, 'event failed');
          }
          reply({ ok: false, error: toPublicError(err) });
        }
      });
    }

    handle(
      'message:send',
      async (payload) => {
        const message = await chat.sendMessage(user, payload);
        return { message };
      },
      { limited: false }, // has its own, stricter limit
    );

    handle('conversation:read', async (payload) => ({
      at: await chat.markRead(user.uid, payload.peerId),
    }));

    handle('conversation:delivered', async (payload) => ({
      at: await chat.markDelivered(user.uid, payload.peerId),
    }));

    socket.on('typing', async (payload) => {
      try {
        if (!typingLimiter.take(user.uid)) return;
        const body = requireObject(payload);
        if (typeof body.isTyping !== 'boolean') return;
        const { peerId, conversationId: id } = await chat.resolvePeer(user.uid, body.peerId);
        if (peerId === BUDDY_ID) return;
        if (body.isTyping) typingTo.add(peerId);
        else typingTo.delete(peerId);
        events.emitTo([peerId], 'typing', {
          conversationId: id,
          userId: user.uid,
          isTyping: body.isTyping,
        });
      } catch (err) {
        if (!(err instanceof AppError)) {
          slog.error({ event: 'typing', err: { message: err?.message } }, 'event failed');
        }
      }
    });

    socket.on('disconnect', (reason) => {
      slog.debug({ reason }, 'disconnected');
      if (expiryTimer) clearTimeout(expiryTimer);
      if (revocationTimer) clearInterval(revocationTimer);
      for (const peerId of typingTo) {
        events.emitTo([peerId], 'typing', {
          conversationId: conversationId(user.uid, peerId),
          userId: user.uid,
          isTyping: false,
        });
      }
      presence.disconnect(user.uid, (at) => {
        events.broadcast('presence:update', { userId: user.uid, online: false, lastSeen: at });
        background(users.setLastSeen(user.uid, at), 'lastSeen write', { uid: user.uid });
      });
    });

    if (presence.connect(user.uid)) {
      events.broadcast('presence:update', { userId: user.uid, online: true, lastSeen: null });
    }
    connectWork.run(user.uid, () => {
      if (presence.socketCount(user.uid) === 0) return; // left again before a trailing run
      background(users.upsertProfile(user), 'profile upsert', { uid: user.uid });
      background(chat.deliverPending(user.uid), 'deliver pending', { uid: user.uid });
    });
  });

  return {
    io,
    close() {
      for (const limiter of [handshakesPerIp, connectionsPerUser, eventLimiter, typingLimiter]) {
        limiter.close();
      }
      connectWork.reset();
    },
  };
}

module.exports = { attachSocket, clientIp };
