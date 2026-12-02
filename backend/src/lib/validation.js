'use strict';

const { badRequest } = require('./errors');

const MAX_TEXT_LENGTH = 4000;
const MAX_CLIENT_ID_LENGTH = 64;
const MAX_UID_LENGTH = 128; // Firebase Auth limit
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 320;
const MAX_URL_LENGTH = 2048;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

// C0/C1 control characters (tabs and newlines are handled separately for message text).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Asserts the payload of a socket event is a plain object.
 * @param {unknown} payload
 * @returns {Record<string, unknown>}
 */
function requireObject(payload) {
  if (!isPlainObject(payload)) throw badRequest('Payload must be an object');
  return payload;
}

/**
 * A syntactically valid user id (Firebase uid or `buddy-ai`). Existence is checked elsewhere.
 * @param {unknown} value
 * @param {string} [field]
 * @returns {string}
 */
function parseUserId(value, field = 'peerId') {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_UID_LENGTH ||
    value.includes('/') ||
    value.startsWith('__') ||
    CONTROL_CHARS.test(value)
  ) {
    throw badRequest(`${field} is invalid`);
  }
  return value;
}

/**
 * Message text: trimmed, 1–4000 characters, without control characters other than \t \n \r.
 * @param {unknown} value
 * @returns {string}
 */
function parseMessageText(value) {
  if (typeof value !== 'string') throw badRequest('text must be a string');
  const text = value.replace(TEXT_CONTROL_CHARS, '').replace(/\r\n?/g, '\n').trim();
  if (text.length === 0) throw badRequest('text must not be empty');
  if (text.length > MAX_TEXT_LENGTH) {
    throw badRequest(`text must be at most ${MAX_TEXT_LENGTH} characters`);
  }
  return text;
}

/**
 * Client-generated id used to reconcile optimistic messages: required, 1–64 characters.
 * @param {unknown} value
 * @returns {string}
 */
function parseClientId(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_CLIENT_ID_LENGTH ||
    CONTROL_CHARS.test(value)
  ) {
    throw badRequest(`clientId must be a string of 1-${MAX_CLIENT_ID_LENGTH} characters`);
  }
  return value;
}

/**
 * Pagination query of the messages endpoint.
 * @param {{ before?: unknown, limit?: unknown }} query
 * @returns {{ before: number | null, limit: number }}
 */
function parsePageQuery({ before, limit }) {
  let parsedBefore = null;
  if (before !== undefined && before !== '') {
    if (typeof before !== 'string' || !/^\d{1,15}$/.test(before) || Number(before) <= 0) {
      throw badRequest('before must be a positive integer timestamp in milliseconds');
    }
    parsedBefore = Number(before);
  }
  let parsedLimit = DEFAULT_PAGE_SIZE;
  if (limit !== undefined && limit !== '') {
    if (typeof limit !== 'string' || !/^\d{1,3}$/.test(limit)) {
      throw badRequest(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    parsedLimit = Number(limit);
    if (parsedLimit < 1 || parsedLimit > MAX_PAGE_SIZE) {
      throw badRequest(`limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
  }
  return { before: parsedBefore, limit: parsedLimit };
}

/**
 * Trims a free-form string coming from a token or auth record and caps its length.
 * @param {unknown} value
 * @param {number} max
 * @returns {string | null}
 */
function cleanString(value, max) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, max);
}

/**
 * Display name with the documented fallbacks: name → email local part → 'Unknown user'.
 * @param {unknown} name
 * @param {unknown} email
 */
function displayName(name, email) {
  const cleaned = cleanString(name, MAX_NAME_LENGTH);
  if (cleaned) return cleaned;
  const mail = cleanString(email, MAX_EMAIL_LENGTH);
  if (mail) {
    const local = mail.split('@')[0];
    if (local) return local.slice(0, MAX_NAME_LENGTH);
  }
  return 'Unknown user';
}

/**
 * The public `User` shape from identity fields (token claims or auth records).
 * @param {{ uid: string, name?: unknown, email?: unknown, picture?: unknown }} source
 * @returns {{ uid: string, name: string, email: string | null, picture: string | null }}
 */
function toPublicUser({ uid, name, email, picture }) {
  const pic = cleanString(picture, MAX_URL_LENGTH);
  return {
    uid,
    name: displayName(name, email),
    email: cleanString(email, MAX_EMAIL_LENGTH),
    picture: pic && /^https?:\/\//i.test(pic) ? pic : null,
  };
}

module.exports = {
  MAX_TEXT_LENGTH,
  MAX_CLIENT_ID_LENGTH,
  MAX_UID_LENGTH,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  isPlainObject,
  requireObject,
  parseUserId,
  parseMessageText,
  parseClientId,
  parsePageQuery,
  cleanString,
  displayName,
  toPublicUser,
};
