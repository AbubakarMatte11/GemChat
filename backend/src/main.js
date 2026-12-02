'use strict';

const { loadConfig, loadDotenv, ConfigError } = require('./config');
const { createLogger } = require('./lib/logger');
const { createServer } = require('./server');

const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Installs SIGTERM/SIGINT handlers that close the server gracefully, with a hard timeout.
 * @param {{ close(): Promise<void> }} server
 * @param {import('pino').Logger} logger
 * @param {() => Promise<void> | void} [cleanup]
 */
function handleShutdown(server, logger, cleanup) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      logger.error('graceful shutdown timed out, exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    try {
      await server.close();
      await cleanup?.();
      logger.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

/**
 * Process-level safety nets: log and exit on programmer errors so the platform restarts us.
 * @param {import('pino').Logger} logger
 */
function handleFatalErrors(logger) {
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception');
    process.exit(1);
  });
}

/** Production entry point. */
async function main() {
  loadDotenv();
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  const logger = createLogger({ level: config.logLevel });
  handleFatalErrors(logger);

  const { createFirebaseDeps } = require('./firebase');
  const { createGeminiAi } = require('./gemini');
  const firebase = createFirebaseDeps(config);
  const ai = createGeminiAi({
    apiKey: /** @type {string} */ (config.gemini.apiKey),
    model: config.gemini.model,
    maxOutputTokens: config.gemini.maxOutputTokens,
  });

  const server = createServer({
    config,
    logger,
    db: firebase.db,
    FieldValue: firebase.FieldValue,
    Timestamp: firebase.Timestamp,
    auth: firebase.auth,
    ai,
  });
  handleShutdown(server, logger, () => firebase.close());
  const port = await server.listen(config.port);
  logger.info(
    { port, env: config.nodeEnv, model: config.gemini.model, origins: config.corsOrigins },
    'server listening',
  );
}

module.exports = { main, handleShutdown, handleFatalErrors };
