'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createFakeFirestore } = require('../src/testing/fake-firestore');
const { createFakeAuth } = require('../src/testing/fake-auth');
const { createUserService } = require('../src/services/userService');
const { createLogger } = require('../src/lib/logger');

const logger = createLogger({ level: 'silent' });

describe('user service', () => {
  it('pages through listUsers, skips disabled users, merges lastSeen', async () => {
    const db = createFakeFirestore();
    const auth = createFakeAuth({ pageSize: 2 });
    auth.addUser({ uid: 'dave', name: null, email: 'dave@x.com' });
    auth.addUser({ uid: 'eve', name: 'Eve' }, { disabled: true });
    await db.collection('users').doc('bob').set({ lastSeen: 123 });
    const users = createUserService({ db, auth, logger, cacheTtlMs: 0 });
    const dir = await users.getDirectory();
    assert.deepEqual([...dir.keys()].sort(), ['alice', 'bob', 'carol', 'dave']);
    assert.equal(dir.get('dave').name, 'dave');
    assert.equal(dir.get('bob').lastSeen, 123);
    assert.equal(auth.calls.listUsers, 3); // 5 users / 2 per page
  });

  it('caches the directory for the TTL and invalidates when a new user appears', async () => {
    const db = createFakeFirestore();
    const auth = createFakeAuth();
    let t = 0;
    const users = createUserService({ db, auth, logger, cacheTtlMs: 1000, now: () => t });
    await users.getDirectory();
    await users.getDirectory();
    assert.equal(auth.calls.listUsers, 1);
    t = 1001;
    await users.getDirectory();
    assert.equal(auth.calls.listUsers, 2);
    auth.addUser({ uid: 'zoe', name: 'Zoe' });
    await users.upsertProfile({ uid: 'zoe', name: 'Zoe', email: null, picture: null });
    const dir = await users.getDirectory();
    assert.ok(dir.has('zoe'));
    assert.deepEqual(db.dump('users/zoe'), {
      name: 'Zoe',
      email: null,
      picture: null,
      updatedAt: 1001,
    });
  });

  it('exists() checks auth and ignores disabled or unknown users', async () => {
    const db = createFakeFirestore();
    const auth = createFakeAuth();
    auth.addUser({ uid: 'off' }, { disabled: true });
    const users = createUserService({ db, auth, logger, cacheTtlMs: 1000 });
    assert.equal(await users.exists('bob'), true);
    assert.equal(await users.exists('nobody'), false);
    assert.equal(await users.exists('off'), false);
    assert.equal(await users.exists('buddy-ai'), false);
    const before = auth.calls.getUser;
    assert.equal(await users.exists('bob'), true); // cached
    assert.equal(auth.calls.getUser, before);
  });

  it('caches negative answers (bounded, TTL) so random peer ids do not hit Auth repeatedly', async () => {
    const db = createFakeFirestore();
    const auth = createFakeAuth();
    let t = 0;
    const users = createUserService({
      db,
      auth,
      logger,
      cacheTtlMs: 1000,
      negativeCacheTtlMs: 60_000,
      now: () => t,
    });
    assert.equal(await users.exists('ghost'), false);
    assert.equal(await users.exists('ghost'), false);
    assert.equal(auth.calls.getUser, 1);
    t = 60_001;
    assert.equal(await users.exists('ghost'), false);
    assert.equal(auth.calls.getUser, 2);
    // A user who signs up and connects is no longer "unknown".
    auth.addUser({ uid: 'ghost', name: 'Ghost' });
    await users.upsertProfile({ uid: 'ghost', name: 'Ghost', email: null, picture: null });
    assert.equal(await users.exists('ghost'), true);
  });

  it('answers from a fresh directory without calling Auth', async () => {
    const db = createFakeFirestore();
    const auth = createFakeAuth();
    const users = createUserService({ db, auth, logger, cacheTtlMs: 60_000 });
    await users.getDirectory();
    for (let i = 0; i < 50; i += 1) assert.equal(await users.exists(`random-${i}`), false);
    assert.equal(await users.exists('bob'), true);
    assert.equal(auth.calls.getUser, 0);
  });

  it('mock mode (TTL 0) never caches negatives', async () => {
    const auth = createFakeAuth();
    const users = createUserService({ db: createFakeFirestore(), auth, logger, cacheTtlMs: 0 });
    assert.equal(await users.exists('late'), false);
    auth.addUser({ uid: 'late' });
    assert.equal(await users.exists('late'), true);
  });

  it('setLastSeen writes users/{uid}.lastSeen', async () => {
    const db = createFakeFirestore();
    const users = createUserService({ db, auth: createFakeAuth(), logger, cacheTtlMs: 0 });
    await users.setLastSeen('alice', 99);
    assert.deepEqual(db.dump('users/alice'), { lastSeen: 99 });
  });
});
