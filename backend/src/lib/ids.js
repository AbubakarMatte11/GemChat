'use strict';

/** Constant user id of the Gemini assistant. */
const BUDDY_ID = 'buddy-ai';
/** Display name of the Gemini assistant. */
const BUDDY_NAME = 'Buddy';

/**
 * Deterministic id of the 1:1 conversation between two participants: the two ids, sorted,
 * joined with `_`. Matches the legacy room id format, so existing history stays readable.
 * @param {string} a
 * @param {string} b
 * @returns {string}
 */
function conversationId(a, b) {
  return [a, b].sort().join('_');
}

/**
 * The two participants of a conversation, sorted (the order used in `chats/{id}.participants`).
 * @param {string} a
 * @param {string} b
 * @returns {[string, string]}
 */
function participantsOf(a, b) {
  return /** @type {[string, string]} */ ([a, b].sort());
}

/**
 * Room that every socket of a user joins. All server→client events for a user go to it.
 * @param {string} uid
 */
function userRoom(uid) {
  return `user:${uid}`;
}

module.exports = { BUDDY_ID, BUDDY_NAME, conversationId, participantsOf, userRoom };
