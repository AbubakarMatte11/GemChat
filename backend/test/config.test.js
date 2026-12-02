'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  loadConfig,
  ConfigError,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_MAX_OUTPUT_TOKENS,
  DEFAULT_REVOCATION_CHECK_MINUTES,
} = require('../src/config');

const PEM = '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n';
const valid = {
  FIREBASE_PROJECT_ID: 'demo-project',
  FIREBASE_CLIENT_EMAIL: 'svc@demo-project.iam.gserviceaccount.com',
  FIREBASE_PRIVATE_KEY: PEM,
  GEMINI_API_KEY: 'key-123',
};

function problemsOf(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${err}`);
    return err.problems;
  }
  assert.fail('expected loadConfig to throw');
}

describe('config', () => {
  it('loads a valid development config with defaults', () => {
    const config = loadConfig({ ...valid });
    assert.equal(config.port, 3001);
    assert.equal(config.nodeEnv, 'development');
    assert.equal(config.isProduction, false);
    assert.equal(config.isMock, false);
    assert.equal(config.logLevel, 'info');
    assert.equal(config.gemini.model, DEFAULT_GEMINI_MODEL);
    assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
    assert.equal(config.gemini.apiKey, 'key-123');
    assert.deepEqual(config.corsOrigins, []);
    assert.equal(config.allowLocalhostOrigins, true);
    assert.equal(config.trustProxy, 0);
    assert.ok(Object.isFrozen(config));
  });

  it('unescapes \\n in FIREBASE_PRIVATE_KEY and strips wrapping quotes', () => {
    const config = loadConfig({ ...valid, FIREBASE_PRIVATE_KEY: `"${PEM}"` });
    assert.equal(
      config.firebase.credentials.privateKey,
      '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
    );
    assert.equal(config.firebase.credentials.projectId, 'demo-project');
  });

  it('accepts GOOGLE_APPLICATION_CREDENTIALS instead of the service-account fields', () => {
    const config = loadConfig({ GEMINI_API_KEY: 'k', GOOGLE_APPLICATION_CREDENTIALS: '/key.json' });
    assert.equal(config.firebase.credentials, null);
    assert.equal(config.firebase.credentialsFile, '/key.json');
  });

  it('reports every missing variable at once with a clear message', () => {
    const problems = problemsOf(() => loadConfig({}));
    assert.equal(problems.length, 2);
    assert.match(problems[0], /GEMINI_API_KEY is required/);
    assert.match(problems[1], /FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY/);
    assert.match(problems[1], /GOOGLE_APPLICATION_CREDENTIALS/);
  });

  it('names only the missing service-account fields', () => {
    const problems = problemsOf(() =>
      loadConfig({ GEMINI_API_KEY: 'k', FIREBASE_PROJECT_ID: 'p', FIREBASE_PRIVATE_KEY: PEM }),
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0], /set FIREBASE_CLIENT_EMAIL \(/);
  });

  it('rejects a private key that is not PEM', () => {
    const problems = problemsOf(() => loadConfig({ ...valid, FIREBASE_PRIVATE_KEY: 'nope' }));
    assert.match(problems[0], /PEM/);
  });

  it('validates PORT, LOG_LEVEL, NODE_ENV and TRUST_PROXY', () => {
    const problems = problemsOf(() =>
      loadConfig({
        ...valid,
        PORT: 'abc',
        LOG_LEVEL: 'loud',
        NODE_ENV: 'staging',
        TRUST_PROXY: '-1',
      }),
    );
    assert.equal(problems.length, 4);
    assert.match(problems.join('\n'), /PORT/);
    assert.match(problems.join('\n'), /LOG_LEVEL/);
    assert.match(problems.join('\n'), /NODE_ENV/);
    assert.match(problems.join('\n'), /TRUST_PROXY/);
  });

  it('requires CORS_ORIGINS in production and disables localhost origins there', () => {
    const problems = problemsOf(() => loadConfig({ ...valid, NODE_ENV: 'production' }));
    assert.match(problems[0], /CORS_ORIGINS is required in production/);

    const config = loadConfig({
      ...valid,
      NODE_ENV: 'production',
      PORT: '8080',
      CORS_ORIGINS: 'https://gemchat.web.app, https://gemchat.firebaseapp.com/',
    });
    assert.deepEqual(config.corsOrigins, [
      'https://gemchat.web.app',
      'https://gemchat.firebaseapp.com',
    ]);
    assert.equal(config.allowLocalhostOrigins, false);
    assert.equal(config.trustProxy, 1);
    assert.equal(config.port, 8080);
  });

  it('rejects malformed CORS origins', () => {
    const problems = problemsOf(() =>
      loadConfig({ ...valid, CORS_ORIGINS: 'https://ok.example.com,not a url,https://x.com/path' }),
    );
    assert.equal(problems.length, 2);
  });

  it('refuses to run on Render without NODE_ENV=production', () => {
    const problems = problemsOf(() => loadConfig({ ...valid, RENDER: 'true' }));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /RENDER is set .* set NODE_ENV=production/);
    const ok = loadConfig({
      ...valid,
      RENDER: 'true',
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://app.example.com',
    });
    assert.equal(ok.isProduction, true);
  });

  it('GEMINI_MAX_OUTPUT_TOKENS defaults to 4096 and is validated', () => {
    assert.equal(DEFAULT_GEMINI_MAX_OUTPUT_TOKENS, 4096);
    assert.equal(loadConfig({ ...valid }).gemini.maxOutputTokens, 4096);
    assert.equal(
      loadConfig({ ...valid, GEMINI_MAX_OUTPUT_TOKENS: '8192' }).gemini.maxOutputTokens,
      8192,
    );
    for (const bad of ['0', 'lots', '1.5', '100000']) {
      const problems = problemsOf(() => loadConfig({ ...valid, GEMINI_MAX_OUTPUT_TOKENS: bad }));
      assert.match(problems[0], /GEMINI_MAX_OUTPUT_TOKENS/);
    }
  });

  it('TOKEN_REVOCATION_CHECK_MINUTES defaults to 5, 0 turns it off, and is validated', () => {
    assert.equal(DEFAULT_REVOCATION_CHECK_MINUTES, 5);
    assert.equal(loadConfig({ ...valid }).revocationCheckMs, 5 * 60_000);
    assert.equal(
      loadConfig({ ...valid, TOKEN_REVOCATION_CHECK_MINUTES: '0' }).revocationCheckMs,
      0,
    );
    assert.equal(
      loadConfig({ ...valid, TOKEN_REVOCATION_CHECK_MINUTES: '15' }).revocationCheckMs,
      15 * 60_000,
    );
    for (const bad of ['-1', '61', '2.5', 'soon']) {
      const problems = problemsOf(() =>
        loadConfig({ ...valid, TOKEN_REVOCATION_CHECK_MINUTES: bad }),
      );
      assert.match(problems[0], /TOKEN_REVOCATION_CHECK_MINUTES/);
    }
  });

  it('honours GEMINI_MODEL', () => {
    assert.equal(loadConfig({ ...valid, GEMINI_MODEL: 'gemini-x' }).gemini.model, 'gemini-x');
  });

  it('mock mode needs no credentials', () => {
    const config = loadConfig({}, { mock: true });
    assert.equal(config.isMock, true);
    assert.equal(config.firebase.credentials, null);
    assert.equal(config.directoryCacheTtlMs, 0);
    assert.equal(config.userNegativeCacheTtlMs, 0);
    // The Render guard does not apply to the mock server.
    assert.equal(loadConfig({ RENDER: 'true' }, { mock: true }).isMock, true);
  });
});
