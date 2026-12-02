'use strict';

const path = require('node:path');

const DEFAULT_PORT = 3001;
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
// Generous: on models that "think", thinking tokens count against this budget.
const DEFAULT_GEMINI_MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_REVOCATION_CHECK_MINUTES = 5;
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
const NODE_ENVS = ['development', 'production', 'test'];

class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Loads `.env` files without overriding variables that are already set. `backend/.env` wins
 * over the repository-root `.env`.
 */
function loadDotenv() {
  const dotenv = require('dotenv');
  for (const file of [path.resolve(__dirname, '../.env'), path.resolve(__dirname, '../../.env')]) {
    dotenv.config({ path: file, quiet: true });
  }
}

/** @param {string | undefined} value */
function blank(value) {
  return value === undefined || value.trim() === '';
}

/**
 * Normalises a PEM key that was stored in a single-line env var: strips wrapping quotes and
 * turns literal `\n` sequences into newlines.
 * @param {string} key
 */
function normalisePrivateKey(key) {
  let k = key.trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    k = k.slice(1, -1);
  }
  return k.replace(/\\n/g, '\n');
}

/**
 * @param {string} raw
 * @param {string[]} problems
 */
function parseOrigins(raw, problems) {
  const origins = [];
  for (const entry of raw.split(',')) {
    const value = entry.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.origin === 'null' || url.origin !== value.replace(/\/$/, '')) throw new Error();
      origins.push(url.origin);
    } catch {
      problems.push(
        `CORS_ORIGINS contains "${value}", which is not an origin like https://app.example.com`,
      );
    }
  }
  return origins;
}

/**
 * Reads and validates the environment. Collects every problem and throws one ConfigError so a
 * misconfigured deployment fails fast with a complete, readable message.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ mock?: boolean }} [options] mock: no Google credentials needed (mock server)
 */
function loadConfig(env = process.env, { mock = false } = {}) {
  const problems = [];

  const nodeEnv = blank(env.NODE_ENV) ? 'development' : env.NODE_ENV.trim();
  if (!NODE_ENVS.includes(nodeEnv)) {
    problems.push(`NODE_ENV must be one of ${NODE_ENVS.join(', ')} (got "${nodeEnv}")`);
  }
  const isProduction = nodeEnv === 'production' && !mock;
  // Render sets RENDER=true. Running there without NODE_ENV=production would silently allow
  // localhost origins and rate-limit every user by the proxy's IP (trust proxy off).
  if (!mock && !blank(env.RENDER) && nodeEnv !== 'production') {
    problems.push(
      'RENDER is set but NODE_ENV is not "production": set NODE_ENV=production (and ' +
        'CORS_ORIGINS) in the Render service environment',
    );
  }

  let port = DEFAULT_PORT;
  if (!blank(env.PORT)) {
    port = Number(env.PORT);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      problems.push(`PORT must be an integer between 0 and 65535 (got "${env.PORT}")`);
    }
  }

  const logLevel = blank(env.LOG_LEVEL) ? 'info' : env.LOG_LEVEL.trim().toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) {
    problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${env.LOG_LEVEL}")`);
  }

  const corsOrigins = blank(env.CORS_ORIGINS) ? [] : parseOrigins(env.CORS_ORIGINS, problems);
  if (isProduction && corsOrigins.length === 0) {
    problems.push(
      'CORS_ORIGINS is required in production: a comma-separated list of allowed frontend ' +
        'origins, e.g. https://my-app.web.app,https://my-app.firebaseapp.com',
    );
  }
  // Any http://localhost:* origin is accepted outside production (local dev and the mock server).
  const allowLocalhostOrigins = !isProduction;

  let trustProxy = isProduction ? 1 : 0;
  if (!blank(env.TRUST_PROXY)) {
    trustProxy = Number(env.TRUST_PROXY);
    if (!Number.isInteger(trustProxy) || trustProxy < 0 || trustProxy > 10) {
      problems.push(
        `TRUST_PROXY must be the number of proxy hops, 0-10 (got "${env.TRUST_PROXY}")`,
      );
    }
  }

  let revocationCheckMinutes = DEFAULT_REVOCATION_CHECK_MINUTES;
  if (!blank(env.TOKEN_REVOCATION_CHECK_MINUTES)) {
    revocationCheckMinutes = Number(env.TOKEN_REVOCATION_CHECK_MINUTES);
    if (
      !Number.isInteger(revocationCheckMinutes) ||
      revocationCheckMinutes < 0 ||
      revocationCheckMinutes > 60
    ) {
      problems.push(
        `TOKEN_REVOCATION_CHECK_MINUTES must be an integer between 0 (off) and 60 (got "${env.TOKEN_REVOCATION_CHECK_MINUTES}")`,
      );
    }
  }

  const geminiModel = blank(env.GEMINI_MODEL) ? DEFAULT_GEMINI_MODEL : env.GEMINI_MODEL.trim();
  const geminiApiKey = blank(env.GEMINI_API_KEY) ? null : env.GEMINI_API_KEY.trim();
  let geminiMaxOutputTokens = DEFAULT_GEMINI_MAX_OUTPUT_TOKENS;
  if (!blank(env.GEMINI_MAX_OUTPUT_TOKENS)) {
    geminiMaxOutputTokens = Number(env.GEMINI_MAX_OUTPUT_TOKENS);
    if (
      !Number.isInteger(geminiMaxOutputTokens) ||
      geminiMaxOutputTokens < 1 ||
      geminiMaxOutputTokens > 65_536
    ) {
      problems.push(
        `GEMINI_MAX_OUTPUT_TOKENS must be an integer between 1 and 65536 (got "${env.GEMINI_MAX_OUTPUT_TOKENS}")`,
      );
    }
  }

  /** @type {{ projectId: string, clientEmail: string, privateKey: string } | null} */
  let firebaseCredentials = null;
  const credentialsFile = blank(env.GOOGLE_APPLICATION_CREDENTIALS)
    ? null
    : env.GOOGLE_APPLICATION_CREDENTIALS.trim();
  const projectId = blank(env.FIREBASE_PROJECT_ID) ? null : env.FIREBASE_PROJECT_ID.trim();

  if (!mock) {
    if (!geminiApiKey) problems.push('GEMINI_API_KEY is required (Google AI Studio API key)');

    const trio = {
      FIREBASE_PROJECT_ID: env.FIREBASE_PROJECT_ID,
      FIREBASE_CLIENT_EMAIL: env.FIREBASE_CLIENT_EMAIL,
      FIREBASE_PRIVATE_KEY: env.FIREBASE_PRIVATE_KEY,
    };
    const missing = Object.keys(trio).filter((k) => blank(trio[k]));
    if (missing.length === 0) {
      firebaseCredentials = {
        projectId: /** @type {string} */ (projectId),
        clientEmail: env.FIREBASE_CLIENT_EMAIL.trim(),
        privateKey: normalisePrivateKey(env.FIREBASE_PRIVATE_KEY),
      };
      if (!firebaseCredentials.privateKey.includes('PRIVATE KEY')) {
        problems.push('FIREBASE_PRIVATE_KEY does not look like a PEM private key');
      }
    } else if (!credentialsFile) {
      problems.push(
        `Firebase Admin credentials are missing: set ${missing.join(', ')} ` +
          '(service-account fields) or GOOGLE_APPLICATION_CREDENTIALS (path to a key file)',
      );
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    nodeEnv,
    isProduction,
    isMock: mock,
    port,
    logLevel,
    corsOrigins: Object.freeze(corsOrigins),
    allowLocalhostOrigins,
    trustProxy,
    firebase: Object.freeze({ projectId, credentials: firebaseCredentials, credentialsFile }),
    gemini: Object.freeze({
      apiKey: geminiApiKey,
      model: geminiModel,
      maxOutputTokens: geminiMaxOutputTokens,
    }),
    /**
     * How often open sockets re-check their ID token for revocation / disabled accounts
     * (0 = never; handshakes then skip the check too).
     */
    revocationCheckMs: revocationCheckMinutes * 60_000,
    /** Contacts directory cache lifetime. */
    directoryCacheTtlMs: mock ? 0 : 30_000,
    /** How long "user does not exist" lookups are cached. */
    userNegativeCacheTtlMs: mock ? 0 : 60_000,
  });
}

/** @typedef {ReturnType<typeof loadConfig>} Config */

module.exports = {
  loadConfig,
  loadDotenv,
  ConfigError,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_MAX_OUTPUT_TOKENS,
  DEFAULT_REVOCATION_CHECK_MINUTES,
  DEFAULT_PORT,
};
