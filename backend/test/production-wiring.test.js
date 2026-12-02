'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createGeminiAi } = require('../src/gemini');
const { createFirebaseDeps, classifyVerifyError } = require('../src/firebase');
const { AppError } = require('../src/lib/errors');

describe('Gemini wiring (@google/genai with a stubbed fetch)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stub(body, status = 200) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    };
    return calls;
  }

  it('sends model, contents, systemInstruction and maxOutputTokens; returns response.text', async () => {
    const calls = stub({
      candidates: [
        { content: { role: 'model', parts: [{ text: 'Paris.' }] }, finishReason: 'STOP' },
      ],
    });
    const ai = createGeminiAi({ apiKey: 'k', model: 'gemini-3.5-flash-lite' });
    const text = await ai.generate({
      systemInstruction: 'be brief',
      contents: [{ role: 'user', parts: [{ text: 'Alice: capital of France?' }] }],
      signal: new AbortController().signal,
    });
    assert.equal(text, 'Paris.');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /models\/gemini-3\.5-flash-lite:generateContent$/);
    const body = JSON.parse(calls[0].init.body);
    assert.deepEqual(body.contents, [
      { role: 'user', parts: [{ text: 'Alice: capital of France?' }] },
    ]);
    assert.equal(body.systemInstruction.parts[0].text, 'be brief');
    assert.equal(body.generationConfig.maxOutputTokens, 4096);
    assert.equal(new Headers(calls[0].init.headers).get('x-goog-api-key'), 'k');
  });

  it('throws when the model returns no text (e.g. blocked)', async () => {
    stub({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'SAFETY' }] });
    const ai = createGeminiAi({ apiKey: 'k', model: 'm' });
    await assert.rejects(
      ai.generate({ systemInstruction: 's', contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
      /did not complete the reply \(finishReason: SAFETY\)/,
    );
  });

  it('honours maxOutputTokens', async () => {
    const calls = stub({
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    });
    const ai = createGeminiAi({ apiKey: 'k', model: 'm', maxOutputTokens: 777 });
    await ai.generate({
      systemInstruction: 's',
      contents: [{ role: 'user', parts: [{ text: 'x' }] }],
    });
    assert.equal(JSON.parse(calls[0].init.body).generationConfig.maxOutputTokens, 777);
  });

  it('treats a truncated (MAX_TOKENS) reply as a failure even with partial text', async () => {
    stub({
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'The answer is' }] },
          finishReason: 'MAX_TOKENS',
        },
      ],
    });
    const ai = createGeminiAi({ apiKey: 'k', model: 'm' });
    await assert.rejects(
      ai.generate({ systemInstruction: 's', contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
      /MAX_TOKENS/,
    );
  });

  it('treats a blocked prompt as a failure', async () => {
    stub({ promptFeedback: { blockReason: 'SAFETY' } });
    const ai = createGeminiAi({ apiKey: 'k', model: 'm' });
    await assert.rejects(
      ai.generate({ systemInstruction: 's', contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
      /blocked the prompt/,
    );
  });

  it('treats STOP with only whitespace as a failure', async () => {
    stub({
      candidates: [{ content: { role: 'model', parts: [{ text: '  ' }] }, finishReason: 'STOP' }],
    });
    const ai = createGeminiAi({ apiKey: 'k', model: 'm' });
    await assert.rejects(
      ai.generate({ systemInstruction: 's', contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
      /no text/,
    );
  });

  it('propagates API errors', async () => {
    stub({ error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } }, 429);
    const ai = createGeminiAi({ apiKey: 'k', model: 'm' });
    await assert.rejects(
      ai.generate({ systemInstruction: 's', contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
    );
  });
});

describe('Firebase wiring (offline)', () => {
  it('maps invalid ID tokens to AppError unauthorized', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const deps = createFirebaseDeps({
      firebase: {
        projectId: 'demo-test',
        credentials: {
          projectId: 'demo-test',
          clientEmail: 'svc@demo-test.iam.gserviceaccount.com',
          privateKey,
        },
        credentialsFile: null,
      },
    });
    try {
      await assert.rejects(
        deps.auth.verifyIdToken('not-a-jwt'),
        (err) => err instanceof AppError && err.code === 'unauthorized',
      );
      assert.equal(typeof deps.db.collection, 'function');
      assert.equal(typeof deps.FieldValue.increment, 'function');
      assert.equal(deps.Timestamp.fromMillis(1500).toMillis(), 1500);
    } finally {
      await deps.close();
    }
  });

  it('passes checkRevoked through to firebase-admin and maps revocation to unauthorized', async () => {
    const { getApps } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const before = new Set(getApps());
    const deps = createFirebaseDeps({
      firebase: {
        projectId: 'demo-revoke',
        credentials: {
          projectId: 'demo-revoke',
          clientEmail: 'svc@demo-revoke.iam.gserviceaccount.com',
          privateKey,
        },
        credentialsFile: null,
      },
    });
    try {
      const app = getApps().find((a) => !before.has(a));
      const adminAuth = getAuth(app); // the same per-app instance createFirebaseDeps uses
      const seen = [];
      adminAuth.verifyIdToken = async (_token, checkRevoked) => {
        seen.push(checkRevoked);
        if (checkRevoked) {
          throw Object.assign(new Error('revoked'), { code: 'auth/id-token-revoked' });
        }
        return { uid: 'u1', exp: 123 };
      };
      assert.equal((await deps.auth.verifyIdToken('t')).uid, 'u1');
      await assert.rejects(
        deps.auth.verifyIdToken('t', { checkRevoked: true }),
        (e) => e instanceof AppError && e.code === 'unauthorized',
      );
      assert.deepEqual(seen, [false, true]);
    } finally {
      await deps.close();
    }
  });
});

describe('verifyIdToken error classification', () => {
  const err = (code, message) => Object.assign(new Error(message), { code });

  it('genuine token problems are unauthorized', () => {
    for (const e of [
      err('auth/id-token-expired', 'Firebase ID token has expired.'),
      err('auth/id-token-revoked', 'revoked'),
      err('auth/user-disabled', 'disabled'),
      err('auth/user-not-found', 'gone'),
      err('auth/argument-error', 'Decoding Firebase ID token failed.'),
      err('auth/argument-error', 'Firebase ID token has invalid signature.'),
      err('auth/argument-error', 'Firebase ID token has incorrect "aud" (audience) claim.'),
      err(
        'auth/argument-error',
        'Firebase ID token has "kid" claim which does not correspond to a known public key.',
      ),
    ]) {
      assert.equal(classifyVerifyError(e), 'unauthorized', e.message);
    }
  });

  it('key-fetch / network failures and unknown errors are unavailable', () => {
    for (const e of [
      err('auth/argument-error', 'Error fetching public keys for Google certs: backend error'),
      err(
        'auth/argument-error',
        'Error while making request: getaddrinfo ENOTFOUND www.googleapis.com',
      ),
      err('auth/argument-error', 'Error while making request: connect ETIMEDOUT 1.2.3.4:443'),
      err('auth/argument-error', 'Error fetching public keys.'),
      err('auth/internal-error', 'boom'),
      err('app/network-error', 'socket hang up'),
      new Error('something else'),
    ]) {
      assert.equal(classifyVerifyError(e), 'unavailable', e.message);
    }
  });

  it('the production verifier wraps them as AppError unauthorized / unavailable', async () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const deps = createFirebaseDeps({
      firebase: {
        projectId: 'demo-classify',
        credentials: {
          projectId: 'demo-classify',
          clientEmail: 'svc@demo-classify.iam.gserviceaccount.com',
          privateKey,
        },
        credentialsFile: null,
      },
    });
    // A structurally valid RS256 JWT for the project, so verification reaches the key fetch.
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const jwt = [
      b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' }),
      b64({
        iss: 'https://securetoken.google.com/demo-classify',
        aud: 'demo-classify',
        sub: 'u1',
        iat: now,
        exp: now + 3600,
        auth_time: now,
      }),
      'c2ln',
    ].join('.');
    const realFetch = globalThis.fetch;
    try {
      await assert.rejects(
        deps.auth.verifyIdToken('not-a-jwt'),
        (e) => e instanceof AppError && e.code === 'unauthorized',
      );
      // Simulate Google's certs endpoint being unreachable (DNS failure) for the key fetch.
      const https = require('node:https');
      const realRequest = https.request;
      https.request = (...args) => {
        const req = realRequest.call(https, 'https://127.0.0.1:1/', ...args.slice(1));
        return req;
      };
      try {
        await assert.rejects(
          deps.auth.verifyIdToken(jwt),
          (e) => e instanceof AppError && e.code === 'unavailable',
        );
      } finally {
        https.request = realRequest;
      }
    } finally {
      globalThis.fetch = realFetch;
      await deps.close();
    }
  });
});

describe('production entry point', () => {
  it('fails fast with a clear message when configuration is missing', () => {
    const blankEnv = {
      PATH: process.env.PATH,
      // Whitespace counts as unset and stops dotenv from filling these from a local .env.
      GEMINI_API_KEY: ' ',
      FIREBASE_PROJECT_ID: ' ',
      FIREBASE_CLIENT_EMAIL: ' ',
      FIREBASE_PRIVATE_KEY: ' ',
      GOOGLE_APPLICATION_CREDENTIALS: ' ',
    };
    const res = spawnSync(process.execPath, [path.join(__dirname, '../server.js')], {
      env: blankEnv,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Invalid configuration/);
    assert.match(res.stderr, /GEMINI_API_KEY is required/);
    assert.match(res.stderr, /Firebase Admin credentials are missing/);
  });
});
