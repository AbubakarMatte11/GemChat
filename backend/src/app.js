'use strict';

const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');

const { AppError, notFound, toPublicError } = require('./lib/errors');
const { requireAuth } = require('./http/auth');
const { createOriginCheck, corsOptions } = require('./http/cors');

/**
 * Builds the Express application.
 *
 * @param {{
 *   config: import('./config').Config,
 *   logger: import('pino').Logger,
 *   auth: import('./server').Deps['auth'],
 *   services: ReturnType<typeof import('./services').createServices>,
 *   limits?: import('./server').Deps['limits'],
 * }} deps
 * @param {{ staticDir?: string, testRoutes?: { reset(): Promise<void> } }} [options]
 *   Mock server only: serve the frontend and expose POST /__test__/reset.
 */
function createApp({ config, logger, auth, services, limits }, options = {}) {
  if ((options.staticDir || options.testRoutes) && !config.isMock) {
    throw new Error('Static files and test routes are only available in mock mode');
  }
  const log = logger.child({ component: 'http' });
  const app = express();
  const isAllowedOrigin = createOriginCheck(config);

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple');

  // Request id + access log (method, path, status, duration; never headers or bodies).
  app.use((req, res, next) => {
    const incoming = req.get('x-request-id');
    req.id = incoming && /^[\w-]{1,64}$/.test(incoming) ? incoming : crypto.randomUUID();
    res.setHeader('X-Request-Id', req.id);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      log.info(
        {
          reqId: req.id,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          ms: Math.round(ms),
        },
        'request',
      );
    });
    next();
  });

  app.use(
    helmet(
      options.staticDir
        ? // The mock server also serves the frontend, which loads Firebase/Socket.IO scripts.
          { contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }
        : {},
    ),
  );
  app.use(cors(corsOptions(isAllowedOrigin)));

  app.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ status: 'ok', uptime: Math.round(process.uptime()) });
  });

  const httpLimit = limits?.http ?? { limit: 300, windowMs: 60_000 };
  const api = express.Router();
  api.use(
    rateLimit({
      windowMs: httpLimit.windowMs,
      limit: httpLimit.limit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (_req, res) => {
        res
          .status(429)
          .json({ error: { code: 'rate_limited', message: 'Too many requests, slow down' } });
      },
    }),
  );
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(requireAuth(auth));

  api.get('/me', (req, res) => {
    res.json({ user: req.user });
  });

  api.get('/contacts', async (req, res) => {
    res.json({ contacts: await services.chat.listContacts(req.user.uid) });
  });

  api.get('/conversations', async (req, res) => {
    res.json({ conversations: await services.chat.listConversations(req.user.uid) });
  });

  api.get('/conversations/:peerId/messages', async (req, res) => {
    const { before, limit } = req.query;
    res.json(await services.chat.getMessages(req.user.uid, req.params.peerId, { before, limit }));
  });

  app.use('/api', express.json({ limit: '16kb' }), api);

  if (options.testRoutes) {
    const { testRoutes } = options;
    app.post('/__test__/reset', async (_req, res) => {
      await testRoutes.reset();
      res.json({ ok: true });
    });
  }

  if (options.staticDir) {
    app.use(express.static(options.staticDir, { index: 'index.html' }));
  }

  app.use((_req, _res, next) => {
    next(notFound('Route not found'));
  });

  // Central error handler: client-safe messages only, never stack traces.
  app.use((err, req, res, _next) => {
    let error = err;
    if (!(err instanceof AppError)) {
      if (err && err.type === 'entity.parse.failed') {
        error = new AppError('bad_request', 'Malformed JSON body');
      } else if (err && err.type === 'entity.too.large') {
        error = new AppError('bad_request', 'Request body too large');
      } else {
        log.error(
          { reqId: req.id, err: { name: err?.name, message: err?.message, stack: err?.stack } },
          'unhandled error',
        );
      }
    }
    const status = error instanceof AppError ? error.status : 500;
    if (res.headersSent) return;
    if (status === 503) res.set('Retry-After', '5');
    res.status(status).json({ error: toPublicError(error) });
  });

  return app;
}

module.exports = { createApp };
