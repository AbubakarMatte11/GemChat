'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { io: ioClient } = require('socket.io-client');

const { startMockServer, FRONTEND_DIR } = require('../scripts/mock-server');
const { mockToken, SEED_USERS } = require('../src/testing/fake-auth');

const alice = mockToken(SEED_USERS[0]);

describe('mock server', () => {
  let mock;
  let base;
  before(async () => {
    mock = await startMockServer({
      env: { PORT: '0', LOG_LEVEL: 'silent', MOCK_AI_DELAY_MS: '10' },
    });
    base = `http://127.0.0.1:${mock.port}`;
  });
  after(async () => {
    await mock.server.close();
  });

  it('binds to 127.0.0.1 by default (forgeable tokens must not be reachable remotely)', () => {
    assert.equal(mock.host, '127.0.0.1');
    assert.equal(mock.server.httpServer.address().address, '127.0.0.1');
  });

  it('HOST overrides the bind address', async () => {
    const other = await startMockServer({
      env: { PORT: '0', LOG_LEVEL: 'silent', HOST: '0.0.0.0' },
    });
    try {
      assert.equal(other.server.httpServer.address().address, '0.0.0.0');
    } finally {
      await other.server.close();
    }
  });

  it('serves /health', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'ok');
  });

  it('serves the static frontend on the same origin', async (t) => {
    const index = path.join(FRONTEND_DIR, 'index.html');
    if (!fs.existsSync(index)) return t.skip('frontend/index.html not present');
    const res = await fetch(`${base}/index.html`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const expected = fs
      .readFileSync(index, 'utf8')
      .replace(/https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\//g, '/__mock__/');
    assert.equal(await res.text(), expected);
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
  });

  it('points the pages at local Firebase Auth stand-ins instead of the CDN', async (t) => {
    if (!fs.existsSync(path.join(FRONTEND_DIR, 'login.html'))) return t.skip('no frontend');
    for (const page of ['/', '/index.html', '/login.html']) {
      const res = await fetch(`${base}${page}`);
      assert.equal(res.status, 200, page);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const html = await res.text();
      assert.doesNotMatch(html, /gstatic\.com\/firebasejs/, page);
      assert.match(html, /"firebase\/app": "\/__mock__\/firebase-app\.js"/, page);
      assert.match(html, /"firebase\/auth": "\/__mock__\/firebase-auth\.js"/, page);
    }
    for (const file of ['firebase-app.js', 'firebase-auth.js']) {
      const res = await fetch(`${base}/__mock__/${file}`);
      assert.equal(res.status, 200, file);
      assert.match(res.headers.get('content-type'), /javascript/);
      assert.match(await res.text(), /export /);
    }
    const missing = await fetch(`${base}/__mock__/nope.js`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type'), /json/);
  });

  it('seeds alice, bob and carol', async () => {
    const res = await fetch(`${base}/api/contacts`, {
      headers: { Authorization: `Bearer ${alice}` },
    });
    const { contacts } = await res.json();
    assert.deepEqual(
      contacts.map((c) => c.uid),
      ['buddy-ai', 'bob', 'carol'],
    );
  });

  it('adds any user presenting a valid mock token to the directory', async () => {
    const dave = mockToken({ uid: 'dave', name: 'Dave Doe', email: 'dave@example.com' });
    await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${dave}` } });
    const res = await fetch(`${base}/api/contacts`, {
      headers: { Authorization: `Bearer ${alice}` },
    });
    const { contacts } = await res.json();
    assert.ok(contacts.some((c) => c.uid === 'dave' && c.name === 'Dave Doe'));
  });

  it('allows localhost origins for CORS', async () => {
    const res = await fetch(`${base}/health`, { headers: { Origin: 'http://localhost:4173' } });
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:4173');
  });

  it('runs the real socket flow with the fake AI, and POST /__test__/reset clears state', async () => {
    const socket = ioClient(base, {
      auth: { token: alice },
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    const reply = new Promise((resolve) =>
      socket.on('message:new', (p) => p.message.authorId === 'buddy-ai' && resolve(p.message)),
    );
    const ack = await socket.timeout(2000).emitWithAck('message:send', {
      peerId: 'buddy-ai',
      text: 'ping',
      clientId: 'c1',
    });
    assert.equal(ack.ok, true);
    assert.equal((await reply).text, 'Buddy (mock) reply: ping');

    const disconnected = new Promise((resolve) => socket.once('disconnect', resolve));
    const res = await fetch(`${base}/__test__/reset`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    await disconnected; // reset disconnects every socket
    socket.close();

    const conv = await fetch(`${base}/api/conversations`, {
      headers: { Authorization: `Bearer ${alice}` },
    });
    assert.deepEqual(await conv.json(), { conversations: [] });
    const contacts = await (
      await fetch(`${base}/api/contacts`, { headers: { Authorization: `Bearer ${alice}` } })
    ).json();
    assert.deepEqual(
      contacts.contacts.map((c) => c.uid),
      ['buddy-ai', 'bob', 'carol'],
    );
  });

  it('`npm run dev:mock` entry point boots and logs its URL', async () => {
    const child = spawn(process.execPath, [path.join(__dirname, '../scripts/mock-server.js')], {
      env: { ...process.env, PORT: '0', LOG_LEVEL: 'silent' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const line = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`no listen line: ${out}`)), 5000);
        child.stdout.on('data', (chunk) => {
          out += chunk;
          const m = /mock server listening on (http:\/\/localhost:\d+)/.exec(out);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        child.on('exit', (code) => reject(new Error(`exited ${code}: ${out}`)));
      });
      const res = await fetch(`${line}/health`);
      assert.equal(res.status, 200);
    } finally {
      const exited = new Promise((resolve) =>
        child.once('exit', (code, signal) => resolve({ code, signal })),
      );
      child.kill('SIGTERM');
      const { code, signal } = await exited;
      if (process.platform === 'win32') {
        // Windows has no catchable SIGTERM: kill() terminates the process outright, so the
        // graceful-shutdown path cannot run. It is still exercised on POSIX (and in CI).
        assert.equal(signal, 'SIGTERM');
      } else {
        assert.equal(code, 0);
      }
    }
  });
});
