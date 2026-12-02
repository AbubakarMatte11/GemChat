import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** Imports a fresh copy of config.js as if the page were served from `hostname`. */
async function loadConfig(hostname, override) {
  globalThis.window = { location: { hostname }, GEMCHAT_CONFIG: override };
  try {
    const url = new URL(`../js/config.js?host=${hostname}&n=${Math.random()}`, import.meta.url);
    return (await import(url.href)).config;
  } finally {
    delete globalThis.window;
  }
}

describe('config', () => {
  test('uses the local backend on localhost and the Render backend elsewhere', async () => {
    assert.equal((await loadConfig('localhost')).apiBaseUrl, 'http://localhost:3001');
    assert.equal((await loadConfig('127.0.0.1')).apiBaseUrl, 'http://localhost:3001');
    assert.equal(
      (await loadConfig('whatsapp-clone-danish.web.app')).apiBaseUrl,
      'https://gemchat-backend.onrender.com',
    );
  });

  test('window.GEMCHAT_CONFIG overrides the API URL (trailing slashes removed) and Firebase keys', async () => {
    const config = await loadConfig('example.com', {
      apiBaseUrl: 'https://api.example.com//',
      firebase: { authDomain: 'example.com' },
    });
    assert.equal(config.apiBaseUrl, 'https://api.example.com');
    assert.equal(config.firebase.authDomain, 'example.com');
    assert.equal(config.firebase.projectId, 'whatsapp-clone-danish');
  });

  test('.firebaserc deploys to the Firebase project the web app signs in with', async () => {
    const rc = JSON.parse(readFileSync(new URL('../../.firebaserc', import.meta.url), 'utf8'));
    assert.equal(rc.projects.default, (await loadConfig('localhost')).firebase.projectId);
  });
});
