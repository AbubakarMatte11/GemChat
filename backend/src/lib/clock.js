'use strict';

/**
 * A strictly increasing millisecond clock. Message timestamps are the pagination cursor
 * (`before=<ms>`), so two messages created by this process never share a millisecond, and
 * watermarks taken after a message are never smaller than that message's timestamp.
 * @param {() => number} [now]
 */
function createClock(now = Date.now) {
  let last = 0;
  return {
    /** Next unique timestamp, for a new message. */
    next() {
      last = Math.max(now(), last + 1);
      return last;
    },
    /** Current time, never earlier than the last issued message timestamp (for watermarks). */
    current() {
      last = Math.max(now(), last);
      return last;
    },
  };
}

module.exports = { createClock };
