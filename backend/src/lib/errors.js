'use strict';

/** HTTP status for every error code of the public API contract. */
const STATUS_BY_CODE = Object.freeze({
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  rate_limited: 429,
  internal: 500,
  unavailable: 503,
});

/**
 * An error that is safe to show to API clients. Anything that is not an AppError is reported to
 * clients as a generic `internal` error and its details are only logged.
 */
class AppError extends Error {
  /**
   * @param {keyof typeof STATUS_BY_CODE} code
   * @param {string} message client-safe message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = 'AppError';
    this.code = code;
    this.status = STATUS_BY_CODE[code] ?? 500;
    this.expose = true;
  }
}

const badRequest = (message = 'Bad request') => new AppError('bad_request', message);
const unauthorized = (message = 'Authentication required') => new AppError('unauthorized', message);
const forbidden = (message = 'Forbidden') => new AppError('forbidden', message);
const notFound = (message = 'Not found') => new AppError('not_found', message);
const rateLimited = (message = 'Too many requests, slow down') =>
  new AppError('rate_limited', message);
const unavailable = (message = 'Service temporarily unavailable, please retry') =>
  new AppError('unavailable', message);

/**
 * Converts any thrown value into the public `{ code, message }` shape without leaking internals.
 * @param {unknown} err
 * @returns {{ code: string, message: string }}
 */
function toPublicError(err) {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  return { code: 'internal', message: 'Something went wrong' };
}

module.exports = {
  AppError,
  STATUS_BY_CODE,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  rateLimited,
  unavailable,
  toPublicError,
};
