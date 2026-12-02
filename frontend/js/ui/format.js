/**
 * Pure formatting helpers (no DOM access). All date helpers take optional
 * `{ locale, timeZone }` so they are deterministic in tests; in the browser both default to
 * the user's settings.
 */

const DAY_MS = 86_400_000;
const formatterCache = new Map();

/** @returns {Intl.DateTimeFormat} */
function dtf(locale, options) {
  const key = JSON.stringify([locale ?? null, options]);
  let f = formatterCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(key, f);
  }
  return f;
}

/** Calendar day number (days since epoch) of `ts` in `timeZone` (default: local). */
export function dayNumber(ts, timeZone) {
  const parts = dtf('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(new Date(ts));
  const get = (type) => Number(parts.find((p) => p.type === type)?.value);
  return Math.round(Date.UTC(get('year'), get('month') - 1, get('day')) / DAY_MS);
}

/** Whole calendar days between `ts` and `now` (0 = same day, 1 = yesterday, …). */
export function dayDiff(ts, now, { timeZone } = {}) {
  return dayNumber(now, timeZone) - dayNumber(ts, timeZone);
}

/** True when both timestamps fall on the same calendar day. */
export function isSameDay(a, b, { timeZone } = {}) {
  return dayNumber(a, timeZone) === dayNumber(b, timeZone);
}

/** "14:02" (en-GB) / "2:02 PM" (en-US). */
export function formatTime(ts, { locale, timeZone } = {}) {
  return dtf(locale, { timeStyle: 'short', timeZone }).format(new Date(ts));
}

/** Long, unambiguous timestamp for tooltips. */
export function formatFullDateTime(ts, { locale, timeZone } = {}) {
  return dtf(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(ts));
}

/**
 * Compact timestamp for the conversation list: time today, "Yesterday", weekday within the
 * last week, otherwise a short numeric date.
 */
export function formatListTimestamp(ts, now, { locale, timeZone } = {}) {
  if (!Number.isFinite(ts)) return '';
  const diff = dayDiff(ts, now, { timeZone });
  if (diff <= 0) return formatTime(ts, { locale, timeZone });
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return dtf(locale, { weekday: 'short', timeZone }).format(new Date(ts));
  return dtf(locale, { day: '2-digit', month: '2-digit', year: '2-digit', timeZone }).format(
    new Date(ts),
  );
}

/** Label for the date separator between messages: "Today", "Yesterday" or a full date. */
export function formatDateSeparator(ts, now, { locale, timeZone } = {}) {
  const diff = dayDiff(ts, now, { timeZone });
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return dtf(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone,
  }).format(new Date(ts));
}

/** Header status line for a peer: "online", "last seen today at 14:02", … */
export function formatPresence(online, lastSeen, now, { locale, timeZone } = {}) {
  if (online) return 'online';
  if (!Number.isFinite(lastSeen) || !lastSeen) return 'offline';
  const diff = dayDiff(lastSeen, now, { timeZone });
  const time = formatTime(lastSeen, { locale, timeZone });
  if (diff <= 0) return `last seen today at ${time}`;
  if (diff === 1) return `last seen yesterday at ${time}`;
  if (diff < 7) {
    const weekday = dtf(locale, { weekday: 'long', timeZone }).format(new Date(lastSeen));
    return `last seen ${weekday} at ${time}`;
  }
  const date = dtf(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone }).format(
    new Date(lastSeen),
  );
  return `last seen ${date}`;
}

/** Up to two initials from a display name (falls back to the e-mail, then "?"). */
export function initials(name, email) {
  const source = String(name || '').trim() || String(email || '').split('@')[0] || '';
  const words = source
    .split(/[\s._-]+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+/u, ''))
    .filter(Boolean);
  if (words.length === 0) return '?';
  const first = Array.from(words[0])[0] ?? '';
  const last = words.length > 1 ? (Array.from(words[words.length - 1])[0] ?? '') : '';
  return (first + last).toUpperCase() || '?';
}

/** First name for greetings. */
export function firstName(name, email) {
  const n = String(name || '').trim();
  if (n) return n.split(/\s+/)[0];
  const local = String(email || '').split('@')[0];
  return local || 'there';
}

/**
 * Avatar background colours. Every entry has ≥ 4.5:1 contrast with white text.
 */
export const AVATAR_COLORS = Object.freeze([
  '#4F51D6', // indigo
  '#0E7490', // cyan
  '#047857', // emerald
  '#B45309', // amber
  '#BE123C', // rose
  '#7C3AED', // violet
  '#C2410C', // orange
  '#1D4ED8', // blue
  '#A21CAF', // fuchsia
  '#0F766E', // teal
  '#4D7C0F', // lime
  '#9F1239', // crimson
]);

/** 32-bit FNV-1a hash of a string. */
export function hashString(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Deterministic index into AVATAR_COLORS for an id. */
export function colorIndexFor(id) {
  return hashString(String(id ?? '')) % AVATAR_COLORS.length;
}

/** Deterministic avatar colour for an id. */
export function colorFor(id) {
  return AVATAR_COLORS[colorIndexFor(id)];
}

/** "(3) GemChat" */
export function documentTitle(unread, base = 'GemChat') {
  return unread > 0 ? `(${unread > 99 ? '99+' : unread}) ${base}` : base;
}

/** Badge text: 1…99, then "99+". */
export function badgeText(count) {
  return count > 99 ? '99+' : String(count);
}

/** Collapse whitespace and cut to `max` characters for previews. */
export function truncate(text, max = 120) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}
