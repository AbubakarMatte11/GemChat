'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const ids = require('../src/lib/ids');
const v = require('../src/lib/validation');
const { AppError, toPublicError, STATUS_BY_CODE } = require('../src/lib/errors');
const { createClock } = require('../src/lib/clock');
const { createRateLimiter } = require('../src/lib/rate-limiter');
const { createOriginCheck } = require('../src/http/cors');
const { createKeyedThrottle } = require('../src/lib/throttle');
const { createTtlSet } = require('../src/lib/ttl-cache');
const { clientIp } = require('../src/socket');

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
}

describe('ids', () => {
  it('conversationId sorts and joins with _ (legacy room id format)', () => {
    assert.equal(ids.conversationId('zed', 'abc'), 'abc_zed');
    assert.equal(ids.conversationId('abc', 'zed'), 'abc_zed');
    assert.equal(ids.conversationId('alice', ids.BUDDY_ID), 'alice_buddy-ai');
    assert.deepEqual(ids.participantsOf('b', 'a'), ['a', 'b']);
  });
  it('constants and rooms', () => {
    assert.equal(ids.BUDDY_ID, 'buddy-ai');
    assert.equal(ids.userRoom('u1'), 'user:u1');
  });
});

describe('validation', () => {
  it('parseUserId', () => {
    assert.equal(v.parseUserId('abc123'), 'abc123');
    assert.equal(v.parseUserId('buddy-ai'), 'buddy-ai');
    for (const bad of [undefined, null, 5, '', 'a/b', '__x__', 'a\nb', 'x'.repeat(129), {}, []]) {
      assert.equal(
        codeOf(() => v.parseUserId(bad)),
        'bad_request',
        String(bad),
      );
    }
  });

  it('parseMessageText trims and bounds 1-4000', () => {
    assert.equal(v.parseMessageText('  hi  '), 'hi');
    assert.equal(v.parseMessageText('a\r\nb'), 'a\nb');
    assert.equal(v.parseMessageText('a\u0000b'), 'ab');
    assert.equal(v.parseMessageText('x'.repeat(4000)).length, 4000);
    assert.equal(v.parseMessageText(` ${'x'.repeat(4000)} `).length, 4000);
    for (const bad of ['', '   ', '\n\t', 'x'.repeat(4001), 42, null, undefined, ['a']]) {
      assert.equal(
        codeOf(() => v.parseMessageText(bad)),
        'bad_request',
      );
    }
  });

  it('parseClientId requires 1-64 chars', () => {
    assert.equal(v.parseClientId('c-1'), 'c-1');
    assert.equal(v.parseClientId('x'.repeat(64)).length, 64);
    for (const bad of [undefined, null, '', 'x'.repeat(65), 1, 'a\nb']) {
      assert.equal(
        codeOf(() => v.parseClientId(bad)),
        'bad_request',
      );
    }
  });

  it('parsePageQuery', () => {
    assert.deepEqual(v.parsePageQuery({}), { before: null, limit: 50 });
    assert.deepEqual(v.parsePageQuery({ before: '1700000000000', limit: '100' }), {
      before: 1700000000000,
      limit: 100,
    });
    assert.deepEqual(v.parsePageQuery({ limit: '1' }), { before: null, limit: 1 });
    for (const q of [
      { limit: '0' },
      { limit: '101' },
      { limit: 'abc' },
      { limit: '-1' },
      { limit: '1.5' },
      { limit: ['1', '2'] },
      { before: 'yesterday' },
      { before: '0' },
      { before: '-5' },
      { before: '1e12' },
    ]) {
      assert.equal(
        codeOf(() => v.parsePageQuery(q)),
        'bad_request',
        JSON.stringify(q),
      );
    }
  });

  it('requireObject accepts only plain objects', () => {
    assert.deepEqual(v.requireObject({ a: 1 }), { a: 1 });
    for (const bad of [null, undefined, 'x', 1, [], new Date()]) {
      assert.equal(
        codeOf(() => v.requireObject(bad)),
        'bad_request',
      );
    }
  });

  it('displayName falls back to the email local part, then Unknown user', () => {
    assert.equal(v.displayName(' Ann ', 'a@x.com'), 'Ann');
    assert.equal(v.displayName('', 'jane.doe@x.com'), 'jane.doe');
    assert.equal(v.displayName(null, null), 'Unknown user');
    assert.equal(v.displayName('x'.repeat(500), null).length, 100);
  });

  it('toPublicUser keeps only public fields and http(s) pictures', () => {
    assert.deepEqual(
      v.toPublicUser({ uid: 'u', name: null, email: 'u@x.com', picture: 'javascript:alert(1)' }),
      { uid: 'u', name: 'u', email: 'u@x.com', picture: null },
    );
    assert.equal(
      v.toPublicUser({ uid: 'u', picture: 'https://lh3.googleusercontent.com/a' }).picture,
      'https://lh3.googleusercontent.com/a',
    );
  });
});

describe('errors', () => {
  it('maps codes to statuses and hides non-AppErrors', () => {
    assert.equal(new AppError('not_found', 'x').status, 404);
    assert.deepEqual(STATUS_BY_CODE, {
      bad_request: 400,
      unauthorized: 401,
      forbidden: 403,
      not_found: 404,
      rate_limited: 429,
      internal: 500,
      unavailable: 503,
    });
    assert.deepEqual(toPublicError(new AppError('forbidden', 'nope')), {
      code: 'forbidden',
      message: 'nope',
    });
    assert.deepEqual(toPublicError(new Error('db password is hunter2')), {
      code: 'internal',
      message: 'Something went wrong',
    });
  });
});

describe('clock', () => {
  it('issues strictly increasing timestamps and never goes backwards', () => {
    let t = 1000;
    const clock = createClock(() => t);
    assert.equal(clock.next(), 1000);
    assert.equal(clock.next(), 1001);
    assert.equal(clock.next(), 1002);
    assert.equal(clock.current(), 1002);
    t = 900; // wall clock moved backwards
    assert.equal(clock.next(), 1003);
    t = 5000;
    assert.equal(clock.current(), 5000);
    assert.equal(clock.next(), 5001);
  });
});

describe('rate limiter', () => {
  it('sliding window per key', () => {
    let t = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t });
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.take('a'), false);
    assert.equal(limiter.take('b'), true);
    t = 999;
    assert.equal(limiter.take('a'), false);
    t = 1000;
    assert.equal(limiter.take('a'), true);
    limiter.reset();
    assert.equal(limiter.take('a'), true);
    limiter.close();
  });
});

describe('origin check', () => {
  it('allowlist plus localhost outside production', () => {
    const dev = createOriginCheck({
      corsOrigins: ['https://app.example.com'],
      allowLocalhostOrigins: true,
    });
    assert.equal(dev(undefined), true);
    assert.equal(dev('https://app.example.com'), true);
    assert.equal(dev('http://localhost:5000'), true);
    assert.equal(dev('http://127.0.0.1:3001'), true);
    assert.equal(dev('http://localhost.evil.com'), false);
    assert.equal(dev('https://evil.com'), false);
    const prod = createOriginCheck({
      corsOrigins: ['https://app.example.com'],
      allowLocalhostOrigins: false,
    });
    assert.equal(prod('http://localhost:5000'), false);
    assert.equal(prod('https://app.example.com'), true);
  });
});

describe('keyed throttle', () => {
  it('runs the first call, coalesces calls inside the window into one trailing run', async () => {
    const throttle = createKeyedThrottle({ windowMs: 50 });
    let runs = 0;
    assert.equal(
      throttle.run('a', () => (runs += 1)),
      'ran',
    );
    assert.equal(
      throttle.run('a', () => (runs += 1)),
      'scheduled',
    );
    assert.equal(
      throttle.run('a', () => (runs += 1)),
      'coalesced',
    );
    assert.equal(
      throttle.run('b', () => (runs += 1)),
      'ran',
    );
    assert.equal(runs, 2);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(runs, 3);
    throttle.reset();
  });
  it('windowMs 0 always runs', () => {
    const throttle = createKeyedThrottle({ windowMs: 0 });
    let runs = 0;
    for (let i = 0; i < 3; i += 1) throttle.run('a', () => (runs += 1));
    assert.equal(runs, 3);
  });
});

describe('ttl set', () => {
  it('expires entries and evicts the oldest beyond maxSize', () => {
    let t = 0;
    const set = createTtlSet({ ttlMs: 100, maxSize: 2, now: () => t });
    set.add('a');
    set.add('b');
    set.add('c');
    assert.equal(set.has('a'), false); // evicted
    assert.equal(set.has('b'), true);
    assert.equal(set.size, 2);
    t = 100;
    assert.equal(set.has('b'), false); // expired
    const off = createTtlSet({ ttlMs: 0, maxSize: 2 });
    off.add('x');
    assert.equal(off.has('x'), false);
  });
});

describe('clientIp (trust proxy semantics)', () => {
  const hs = (xff, address = '10.0.0.1') => ({
    address,
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  });
  it('ignores X-Forwarded-For when the proxy is not trusted', () => {
    assert.equal(clientIp(hs('1.2.3.4'), 0), '10.0.0.1');
  });
  it('uses the entry added by the trusted proxy, not a client-forged left-most one', () => {
    assert.equal(clientIp(hs('203.0.113.7'), 1), '203.0.113.7');
    assert.equal(clientIp(hs('6.6.6.6, 203.0.113.7'), 1), '203.0.113.7');
    assert.equal(clientIp(hs('6.6.6.6, 203.0.113.7, 10.1.1.1'), 2), '203.0.113.7');
    assert.equal(clientIp(hs(undefined), 1), '10.0.0.1');
  });
});
