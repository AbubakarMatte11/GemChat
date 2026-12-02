import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  AVATAR_COLORS,
  badgeText,
  colorFor,
  dayDiff,
  documentTitle,
  firstName,
  formatDateSeparator,
  formatListTimestamp,
  formatPresence,
  formatTime,
  initials,
  truncate,
} from '../js/ui/format.js';

const opts = { locale: 'en-GB', timeZone: 'UTC' };
const at = (iso) => Date.parse(iso);
const NOW = at('2026-03-12T10:00:00Z'); // Thursday

describe('time and dates', () => {
  test('formatTime uses the locale', () => {
    assert.equal(formatTime(at('2026-03-12T14:02:00Z'), opts), '14:02');
    assert.equal(
      formatTime(at('2026-03-12T14:02:00Z'), { locale: 'en-US', timeZone: 'UTC' }).replace(
        /\s/g,
        ' ',
      ),
      '2:02 PM',
    );
  });

  test('dayDiff counts calendar days, not 24h periods', () => {
    assert.equal(dayDiff(at('2026-03-11T23:59:00Z'), at('2026-03-12T00:01:00Z'), opts), 1);
    assert.equal(dayDiff(at('2026-03-12T00:00:00Z'), at('2026-03-12T23:59:59Z'), opts), 0);
  });

  test('dayDiff respects the time zone', () => {
    // 23:30 UTC on the 11th is already the 12th in Berlin.
    const ts = at('2026-03-11T23:30:00Z');
    assert.equal(dayDiff(ts, NOW, { timeZone: 'UTC' }), 1);
    assert.equal(dayDiff(ts, NOW, { timeZone: 'Europe/Berlin' }), 0);
  });

  test('formatListTimestamp: today → time, yesterday, weekday, then date', () => {
    assert.equal(formatListTimestamp(at('2026-03-12T08:05:00Z'), NOW, opts), '08:05');
    assert.equal(formatListTimestamp(at('2026-03-11T08:05:00Z'), NOW, opts), 'Yesterday');
    assert.equal(formatListTimestamp(at('2026-03-09T08:05:00Z'), NOW, opts), 'Mon');
    assert.equal(formatListTimestamp(at('2026-03-01T08:05:00Z'), NOW, opts), '01/03/26');
    assert.equal(formatListTimestamp(NaN, NOW, opts), '');
  });

  test('formatDateSeparator across midnight', () => {
    const beforeMidnight = at('2026-03-11T23:59:59Z');
    const afterMidnight = at('2026-03-12T00:00:01Z');
    assert.equal(formatDateSeparator(afterMidnight, NOW, opts), 'Today');
    assert.equal(formatDateSeparator(beforeMidnight, NOW, opts), 'Yesterday');
    assert.equal(
      formatDateSeparator(at('2026-03-02T12:00:00Z'), NOW, opts),
      'Monday, 2 March 2026',
    );
  });

  test('formatPresence', () => {
    assert.equal(formatPresence(true, null, NOW, opts), 'online');
    assert.equal(formatPresence(false, null, NOW, opts), 'offline');
    assert.equal(
      formatPresence(false, at('2026-03-12T09:02:00Z'), NOW, opts),
      'last seen today at 09:02',
    );
    assert.equal(
      formatPresence(false, at('2026-03-11T21:15:00Z'), NOW, opts),
      'last seen yesterday at 21:15',
    );
    assert.equal(
      formatPresence(false, at('2026-03-09T21:15:00Z'), NOW, opts),
      'last seen Monday at 21:15',
    );
    assert.equal(
      formatPresence(false, at('2026-01-09T21:15:00Z'), NOW, opts),
      'last seen 9 Jan 2026',
    );
  });
});

describe('names and colours', () => {
  test('initials', () => {
    assert.equal(initials('Ada Lovelace'), 'AL');
    assert.equal(initials('ada'), 'A');
    assert.equal(initials('  Grace   Brewster Hopper '), 'GH');
    assert.equal(initials('', 'jane.doe@example.com'), 'JD');
    assert.equal(initials('', ''), '?');
    assert.equal(initials('émile zola'), 'ÉZ');
    assert.equal(initials('(Bob) Smith'), 'BS');
  });

  test('firstName', () => {
    assert.equal(firstName('Ada Lovelace'), 'Ada');
    assert.equal(firstName('', 'jane@example.com'), 'jane');
    assert.equal(firstName('', ''), 'there');
  });

  test('colorFor is deterministic and from the palette', () => {
    assert.equal(colorFor('user-1'), colorFor('user-1'));
    assert.ok(AVATAR_COLORS.includes(colorFor('user-1')));
    const distinct = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(colorFor));
    assert.ok(distinct.size > 3, 'colours should vary across ids');
    assert.ok(AVATAR_COLORS.includes(colorFor(undefined)));
  });

  test('avatar palette has AA contrast with white text', () => {
    const lum = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
      const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    for (const color of AVATAR_COLORS) {
      const ratio = 1.05 / (lum(color) + 0.05);
      assert.ok(ratio >= 4.5, `${color} contrast ${ratio.toFixed(2)}`);
    }
  });
});

describe('misc', () => {
  test('documentTitle', () => {
    assert.equal(documentTitle(0), 'GemChat');
    assert.equal(documentTitle(3), '(3) GemChat');
    assert.equal(documentTitle(150), '(99+) GemChat');
  });

  test('badgeText', () => {
    assert.equal(badgeText(5), '5');
    assert.equal(badgeText(100), '99+');
  });

  test('truncate collapses whitespace', () => {
    assert.equal(truncate('a\n\n b'), 'a b');
    assert.equal(truncate('abcdef', 4), 'abc…');
  });
});
