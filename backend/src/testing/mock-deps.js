'use strict';

const { createFakeFirestore, FieldValue, Timestamp } = require('./fake-firestore');
const { createFakeAuth } = require('./fake-auth');
const { createFakeAi } = require('./fake-ai');

/**
 * In-memory dependencies for tests and the mock server (no network, no credentials).
 * @param {{
 *   config: import('../config').Config,
 *   logger: import('pino').Logger,
 *   aiDelayMs?: number,
 *   authPageSize?: number,
 *   ai?: import('../server').Deps['ai'],
 *   limits?: import('../server').Deps['limits'],
 * }} options
 */
function createMockDeps({ config, logger, aiDelayMs = 300, authPageSize, ai, limits }) {
  const db = createFakeFirestore();
  const auth = createFakeAuth({ pageSize: authPageSize });
  const fakeAi = createFakeAi({ delayMs: aiDelayMs });
  return {
    config,
    logger,
    db,
    FieldValue,
    Timestamp,
    auth,
    ai: ai ?? fakeAi,
    fakeAi,
    limits,
    /** Called by POST /__test__/reset after in-memory service state is cleared. */
    onReset() {
      db.reset();
      auth.reset();
      fakeAi.reset();
    },
  };
}

module.exports = { createMockDeps };
