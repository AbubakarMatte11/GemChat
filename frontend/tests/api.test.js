import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, createApi, errorMessage, isTransientError } from '../js/api.js';

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function setup(responses, { getToken } = {}) {
  const forces = [];
  const queue = [...responses];
  const api = createApi({
    baseUrl: 'http://api',
    getToken:
      getToken ||
      ((force) => {
        forces.push(Boolean(force));
        return Promise.resolve(force ? 'fresh' : 'cached');
      }),
    fetchImpl: async () => {
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { api, forces };
}

describe('api error handling', () => {
  test('401 retries once with a force-refreshed token', async () => {
    const { api, forces } = setup([json(401, {}), json(200, { contacts: [{ uid: 'a' }] })]);
    assert.deepEqual(await api.getContacts(), [{ uid: 'a' }]);
    assert.deepEqual(forces, [false, true]);
  });

  test('a second 401 surfaces as unauthorized (the app then signs out)', async () => {
    const { api } = setup([
      json(401, {}),
      json(401, { error: { code: 'unauthorized', message: 'nope' } }),
    ]);
    await assert.rejects(
      api.getContacts(),
      (e) => e instanceof ApiError && e.code === 'unauthorized',
    );
  });

  test('503 unavailable is transient', async () => {
    const { api } = setup([json(503, { error: { code: 'unavailable', message: 'down' } })]);
    await assert.rejects(api.getContacts(), (e) => {
      assert.equal(e.code, 'unavailable');
      assert.equal(isTransientError(e), true);
      assert.match(errorMessage(e), /temporarily unavailable/);
      return true;
    });
  });

  test('503 without a body still maps to unavailable', async () => {
    const { api } = setup([new Response('oops', { status: 503 })]);
    await assert.rejects(api.getMe(), (e) => e.code === 'unavailable');
  });

  test('token refresh failure (offline) is a network error, never unauthorized', async () => {
    const offline = Object.assign(new Error('x'), { code: 'auth/network-request-failed' });
    const { api } = setup([], { getToken: () => Promise.reject(offline) });
    await assert.rejects(api.getContacts(), (e) => e.code === 'network' && isTransientError(e));
  });

  test('failed forced refresh after a 401 is transient too', async () => {
    let calls = 0;
    const { api } = setup([json(401, {})], {
      getToken: (force) => (
        calls++,
        force ? Promise.reject(new Error('offline')) : Promise.resolve('t')
      ),
    });
    await assert.rejects(api.getContacts(), (e) => e.code === 'network');
    assert.equal(calls, 2);
  });

  test('signed-out token error maps to unauthorized', async () => {
    const signedOut = Object.assign(new Error('Not signed in'), { code: 'unauthorized' });
    const { api } = setup([], { getToken: () => Promise.reject(signedOut) });
    await assert.rejects(api.getContacts(), (e) => e.code === 'unauthorized');
  });

  test('fetch failure is a transient network error', async () => {
    const { api } = setup([new TypeError('Failed to fetch')]);
    await assert.rejects(api.getContacts(), (e) => e.code === 'network' && isTransientError(e));
  });

  test('unauthorized and forbidden are not transient', () => {
    assert.equal(isTransientError(new ApiError('unauthorized', 'x', 401)), false);
    assert.equal(isTransientError(new ApiError('forbidden', 'x', 403)), false);
  });
});
