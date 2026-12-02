/**
 * REST client. Adds the Firebase ID token, normalises errors to ApiError and applies a timeout.
 */

export class ApiError extends Error {
  /**
   * @param {string} code  server error code, or 'network' / 'timeout'
   * @param {string} message
   * @param {number} status HTTP status (0 for network errors)
   */
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * @param {{ baseUrl: string, getToken: (force?: boolean) => Promise<string>, fetchImpl?: typeof fetch }} options
 */
export function createApi({ baseUrl, getToken, fetchImpl = (...args) => fetch(...args) }) {
  async function request(path, { method = 'GET', signal, timeout = DEFAULT_TIMEOUT_MS } = {}) {
    let retried = false;
    for (;;) {
      let token;
      try {
        token = await getToken(retried);
      } catch (error) {
        // Signed out → unauthorized. Anything else (offline, token service unreachable) is
        // transient and must never end the session.
        if (error?.code === 'unauthorized') {
          throw new ApiError('unauthorized', 'You are signed out.', 401);
        }
        throw new ApiError('network', 'Could not refresh your session. Check your connection.', 0);
      }
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
        timeout,
      );
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      let response;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: controller.signal,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (controller.signal.aborted) {
          throw new ApiError('timeout', 'The server took too long to respond.', 0);
        }
        throw new ApiError('network', 'Could not reach the server. Check your connection.', 0);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }

      if (response.status === 401 && !retried) {
        retried = true; // token may have just expired: force-refresh once
        continue;
      }
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const err = body?.error;
        const fallbackCode =
          response.status === 401
            ? 'unauthorized'
            : response.status === 503
              ? 'unavailable'
              : 'internal';
        throw new ApiError(
          err?.code || fallbackCode,
          err?.message || `Request failed (${response.status})`,
          response.status,
        );
      }
      return body;
    }
  }

  return {
    request,
    getMe: (opts) => request('/api/me', opts).then((b) => b.user),
    getContacts: (opts) => request('/api/contacts', opts).then((b) => b.contacts || []),
    getConversations: (opts) =>
      request('/api/conversations', opts).then((b) => b.conversations || []),
    /**
     * @param {string} peerId
     * @param {{ before?: number, limit?: number, signal?: AbortSignal }} [opts]
     */
    getMessages(peerId, { before, limit = 50, signal } = {}) {
      const params = new URLSearchParams({ limit: String(limit) });
      if (before) params.set('before', String(before));
      return request(`/api/conversations/${encodeURIComponent(peerId)}/messages?${params}`, {
        signal,
      });
    },
  };
}

/** Errors worth retrying automatically (the session stays valid). */
export const TRANSIENT_CODES = new Set(['network', 'timeout', 'unavailable', 'internal']);
export const isTransientError = (error) => TRANSIENT_CODES.has(error?.code);

/** Friendly text for an error shown in a toast. */
export function errorMessage(error, fallback = 'Something went wrong.') {
  if (error instanceof ApiError) {
    if (error.code === 'rate_limited') return 'You are doing that too often. Please slow down.';
    if (error.code === 'unavailable') {
      return 'GemChat is temporarily unavailable. Retrying shortly…';
    }
    return error.message || fallback;
  }
  return fallback;
}
