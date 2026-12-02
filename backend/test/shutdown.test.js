'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { startTestServer, tokens, emitAck, waitFor } = require('./support/harness');

describe('graceful shutdown', () => {
  it('disconnects sockets, writes lastSeen, aborts AI calls and stops listening', async () => {
    const t = await startTestServer({ aiDelayMs: 10_000 });
    const alice = await t.connect(tokens.alice);
    const typing = waitFor(alice, 'typing', (p) => p.isTyping);
    const ack = await emitAck(alice, 'message:send', {
      peerId: 'buddy-ai',
      text: 'slow',
      clientId: 'c',
    });
    assert.equal(ack.ok, true);
    await typing; // AI call in flight
    const disconnected = new Promise((resolve) => alice.once('disconnect', resolve));

    const started = Date.now();
    await t.server.close();
    assert.ok(Date.now() - started < 2000, 'close() must not wait for the AI call');
    // 'transport close' (not 'io server disconnect'), so clients auto-reconnect to the next
    // instance after a deploy.
    assert.equal(await disconnected, 'transport close');
    assert.equal(typeof t.deps.db.dump('users/alice')?.lastSeen, 'number');
    // No AI reply stored after shutdown.
    assert.equal(t.deps.db.count('chats/alice_buddy-ai/messages/'), 1);
    assert.equal(t.server.httpServer.listening, false);
    await t.server.close(); // idempotent
    alice.close();
  });

  it('close() works when the server never listened', async () => {
    const { createServer } = require('../src/server');
    const { createMockDeps } = require('../src/testing/mock-deps');
    const { testConfig } = require('./support/harness');
    const { createLogger } = require('../src/lib/logger');
    const server = createServer(
      createMockDeps({ config: testConfig(), logger: createLogger({ level: 'silent' }) }),
    );
    await server.close();
  });
});
