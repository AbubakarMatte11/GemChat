'use strict';

const pino = require('pino');

/**
 * Structured JSON logger. Privacy rule for the whole code base: log ids and event names only,
 * never message text, prompts, AI replies or tokens. The redact list is a safety net.
 * @param {{ level?: string, name?: string }} [options]
 * @returns {import('pino').Logger}
 */
function createLogger({ level = 'info', name = 'gemchat-backend' } = {}) {
  return pino({
    level,
    base: { service: name },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'token',
        '*.token',
        'authorization',
        '*.authorization',
        'headers.authorization',
        '*.headers.authorization',
        'text',
        '*.text',
        'prompt',
        '*.prompt',
      ],
      censor: '[redacted]',
    },
  });
}

module.exports = { createLogger };
