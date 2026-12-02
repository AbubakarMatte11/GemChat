/**
 * Socket.IO connection (the client library is loaded as a classic script: global `io`).
 *
 * The handshake `auth` is a function, so every (re)connect sends a fresh ID token.
 */

export class SocketAckError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SocketAckError';
    this.code = code;
  }
}

export const ACK_TIMEOUT_MS = 10_000;

/**
 * @param {{
 *   url: string,
 *   getToken: (force?: boolean) => Promise<string>,
 *   onStatus: (status: 'connecting'|'connected'|'reconnecting'|'offline') => void,
 *   onUnauthorized: () => void,
 *   retryBaseMs?: number,
 *   retryMaxMs?: number,
 *   ioImpl?: typeof io,
 * }} options
 *
 * Failure policy (never sign out on transient problems):
 * - getToken() rejects (offline, waking laptop, Google unreachable): the handshake is not
 *   sent; the socket is closed and retried with backoff.
 * - `connect_error: unavailable` (server can't reach Google's key service) or any other
 *   non-auth error: retried with backoff.
 * - `connect_error: unauthorized`: retried once with a force-refreshed token; only if that
 *   is rejected too is `onUnauthorized` called.
 */
export function createSocket({
  url,
  getToken,
  onStatus,
  onUnauthorized,
  retryBaseMs = 1000,
  retryMaxMs = 30_000,
  ioImpl = globalThis.io,
}) {
  let forceRefresh = false;
  let authRetried = false;
  let retryTimer = 0;
  let attempt = 0;
  let stopped = false;

  const transientStatus = () =>
    globalThis.navigator?.onLine === false ? 'offline' : 'reconnecting';

  /** Close the socket and try again after an exponential backoff delay. */
  function scheduleRetry() {
    if (stopped) return;
    clearTimeout(retryTimer);
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** attempt);
    attempt++;
    onStatus(transientStatus());
    retryTimer = setTimeout(() => {
      retryTimer = 0;
      if (!stopped && !socket.connected) socket.connect();
    }, delay);
  }

  const socket = ioImpl(url, {
    auth: (cb) => {
      const force = forceRefresh;
      getToken(force).then(
        (token) => {
          if (force) forceRefresh = false;
          cb({ token });
        },
        () => {
          // No token right now (offline / token service unreachable). Don't send an empty
          // handshake — the server would answer "unauthorized" and we'd sign the user out.
          socket.disconnect();
          scheduleRetry();
        },
      );
    },
    transports: ['websocket', 'polling'],
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10_000,
  });

  socket.on('connect', () => {
    authRetried = false;
    attempt = 0;
    clearTimeout(retryTimer);
    onStatus('connected');
  });

  socket.on('connect_error', (error) => {
    if (error?.message === 'unauthorized') {
      if (!authRetried) {
        authRetried = true;
        forceRefresh = true;
        onStatus('reconnecting');
        socket.connect();
      } else {
        stopped = true;
        clearTimeout(retryTimer);
        onUnauthorized();
      }
      return;
    }
    // Transport errors keep the manager's own reconnection going (socket.active). Middleware
    // errors such as "unavailable" stop it, so retry ourselves with backoff.
    if (socket.active) onStatus(transientStatus());
    else scheduleRetry();
  });

  socket.on('disconnect', (reason) => {
    if (reason === 'io client disconnect') return;
    onStatus(transientStatus());
    if (reason === 'io server disconnect') {
      // The server closed the connection (e.g. token revoked/expired): retry with a fresh token.
      forceRefresh = true;
      scheduleRetry();
    }
  });

  /**
   * Emit an event and resolve with the ack's `data` ({ ok: true, data }); reject with a
   * SocketAckError on `{ ok: false, error }` or after `timeout` ms.
   */
  function emitWithAck(event, payload, timeout = ACK_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      socket.timeout(timeout).emit(event, payload, (err, response) => {
        if (err) {
          reject(new SocketAckError('timeout', 'The server did not respond in time.'));
        } else if (!response || response.ok !== true) {
          reject(
            new SocketAckError(
              response?.error?.code || 'internal',
              response?.error?.message || 'Request failed.',
            ),
          );
        } else resolve(response.data);
      });
    });
  }

  return {
    socket,
    emitWithAck,
    /** Fire-and-forget (no ack). Dropped while disconnected rather than buffered. */
    emitVolatile(event, payload) {
      if (socket.connected) socket.volatile.emit(event, payload);
    },
    on: (event, handler) => socket.on(event, handler),
    get connected() {
      return socket.connected;
    },
    disconnect() {
      stopped = true;
      clearTimeout(retryTimer);
      socket.disconnect();
    },
    /** Skip any pending backoff delay and reconnect immediately. */
    reconnectNow() {
      if (socket.connected || stopped) return;
      clearTimeout(retryTimer);
      attempt = 0;
      socket.disconnect();
      socket.connect();
    },
  };
}
