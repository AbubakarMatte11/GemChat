// Shared Playwright fixtures for GemChat end-to-end tests.
const fs = require('node:fs');
const path = require('node:path');
const base = require('@playwright/test');

const { expect } = base;

const USERS = {
  alice: { uid: 'alice', name: 'Alice Johnson', email: 'alice@example.com', picture: null },
  bob: { uid: 'bob', name: 'Bob Smith', email: 'bob@example.com', picture: null },
  carol: { uid: 'carol', name: 'Carol Diaz', email: 'carol@example.com', picture: null },
};

const STUBS = {
  'firebase-app.js': fs.readFileSync(path.join(__dirname, 'support/firebase-app.stub.js'), 'utf8'),
  'firebase-auth.js': fs.readFileSync(
    path.join(__dirname, 'support/firebase-auth.stub.js'),
    'utf8',
  ),
};

/** Route the Firebase CDN to local stubs and block every other external request. */
async function prepareContext(context) {
  // Fonts and any other third-party hosts are unreachable in CI; fail them fast.
  // Registered first because Playwright tries the most recently registered route first.
  await context.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (route) => route.abort());
  await context.route('https://www.gstatic.com/firebasejs/**', (route) => {
    const file = new URL(route.request().url()).pathname.split('/').pop();
    if (!STUBS[file]) return route.abort();
    return route.fulfill({ status: 200, contentType: 'text/javascript', body: STUBS[file] });
  });
  await context.addInitScript(() => {
    window.GEMCHAT_CONFIG = { apiBaseUrl: location.origin };
  });
}

/** Create a browser page signed in (or not) as the given user. */
async function openAs(browser, user, { viewport, colorScheme } = {}) {
  const context = await browser.newContext({ viewport, colorScheme });
  await prepareContext(context);
  if (user) {
    // Seed the session once per tab so that signing out sticks across navigations.
    await context.addInitScript((profile) => {
      if (sessionStorage.getItem('__mock_seeded')) return;
      sessionStorage.setItem('__mock_seeded', '1');
      localStorage.setItem('__mock_auth_user', JSON.stringify(profile));
    }, user);
  }
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err));
  page.pageErrors = errors;
  return page;
}

const test = base.test.extend({
  // Every test starts from the seeded mock state.
  resetBackend: [
    async ({ request }, use) => {
      const res = await request.post('/__test__/reset');
      expect(res.ok()).toBeTruthy();
      await use();
    },
    { auto: true },
  ],
  pages: async ({ browser }, use) => {
    const opened = [];
    await use({
      async as(user, options) {
        const page = await openAs(browser, user, options);
        opened.push(page);
        return page;
      },
    });
    for (const page of opened) {
      expect(page.pageErrors, 'uncaught page errors').toEqual([]);
      await page.context().close();
    }
  },
});

/** Load the app and wait until the socket is connected and contacts rendered. */
async function gotoApp(page) {
  await page.goto('/');
  await expect(page.getByTestId('app')).toBeVisible();
  await expect(page.getByTestId('contact-item').first()).toBeVisible();
  await expect(page.getByTestId('connection-banner')).toBeHidden();
}

async function openChat(page, peerId) {
  await page.locator(`[data-testid="contact-item"][data-peer-id="${peerId}"]`).click();
  await expect(page.getByTestId('chat-panel')).toBeVisible();
}

async function send(page, text) {
  const input = page.getByTestId('composer-input');
  await input.fill(text);
  await input.press('Enter');
}

function contact(page, peerId) {
  return page.locator(`[data-testid="contact-item"][data-peer-id="${peerId}"]`);
}

module.exports = { test, expect, USERS, gotoApp, openChat, send, contact };

/**
 * Send `count` messages from one user to another through the real socket API,
 * backing off when the server's rate limiter pushes back.
 */
async function seedMessages(baseURL, from, toUid, count, prefix = 'seed') {
  // socket.io-client is a backend devDependency.
  const { io } = require('../backend/node_modules/socket.io-client');
  const token = 'mock:' + Buffer.from(JSON.stringify(from)).toString('base64url');
  const socket = io(baseURL, { auth: { token }, transports: ['websocket'], forceNew: true });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  try {
    for (let i = 1; i <= count; i++) {
      for (;;) {
        const res = await socket.timeout(5000).emitWithAck('message:send', {
          peerId: toUid,
          text: `${prefix} ${i}`,
          clientId: `${prefix}-${i}`,
        });
        if (res.ok) break;
        if (res.error?.code !== 'rate_limited') throw new Error(JSON.stringify(res.error));
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  } finally {
    socket.close();
  }
}

module.exports.seedMessages = seedMessages;
