const AxeBuilder = require('@axe-core/playwright').default;
const {
  test,
  expect,
  USERS,
  gotoApp,
  openChat,
  send,
  contact,
  seedMessages,
} = require('./fixtures');

const MOBILE = { width: 390, height: 844 };

test.describe('layout and preferences', () => {
  test('mobile: list and chat are separate screens with a back button', async ({ pages }) => {
    const page = await pages.as(USERS.alice, { viewport: MOBILE });
    await gotoApp(page);
    await expect(page.getByTestId('welcome-screen')).toBeHidden();
    await openChat(page, 'bob');
    await expect(page.getByTestId('contact-list')).toBeHidden();
    await expect(page.getByTestId('composer-input')).toBeVisible();
    await page.getByTestId('chat-back').click();
    await expect(page.getByTestId('contact-list')).toBeVisible();
    await expect(page.getByTestId('chat-panel')).toBeHidden();
  });

  test('no horizontal overflow on a small phone', async ({ pages }) => {
    const page = await pages.as(USERS.alice, { viewport: { width: 320, height: 640 } });
    await gotoApp(page);
    await openChat(page, 'bob');
    await send(page, 'a'.repeat(300));
    await send(page, 'https://example.com/' + 'very-long-path-segment-'.repeat(10));
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test('theme choice persists across reloads and defaults to the system scheme', async ({
    pages,
  }) => {
    const page = await pages.as(USERS.alice, { colorScheme: 'dark' });
    await gotoApp(page);
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const darkBg = await bg();

    await page.getByTestId('open-profile').click();
    await expect(page.getByTestId('theme-select')).toHaveValue('system');
    await page.getByTestId('theme-select').selectOption('light');
    await expect.poll(bg).not.toBe(darkBg);
    const lightBg = await bg();

    await page.reload();
    await gotoApp(page);
    expect(await bg()).toBe(lightBg);
    await page.getByTestId('open-profile').click();
    await expect(page.getByTestId('theme-select')).toHaveValue('light');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('profile-drawer')).toBeHidden();
  });

  test('Buddy tip can be dismissed and stays dismissed', async ({ pages }) => {
    const page = await pages.as(USERS.alice);
    await gotoApp(page);
    await openChat(page, 'bob');
    await expect(page.getByTestId('buddy-tip')).toBeVisible();
    await page.getByTestId('buddy-tip-dismiss').click();
    await expect(page.getByTestId('buddy-tip')).toBeHidden();
    await page.reload();
    await gotoApp(page);
    await openChat(page, 'bob');
    await expect(page.getByTestId('buddy-tip')).toBeHidden();
  });

  test('keyboard users can reach and open a conversation', async ({ pages }) => {
    const page = await pages.as(USERS.alice);
    await gotoApp(page);
    await contact(page, 'bob').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('chat-peer-name')).toHaveText('Bob Smith');
    await expect(contact(page, 'bob')).toHaveAttribute('aria-current', /true|page/);
  });
});

test.describe('long conversations', () => {
  test('loads the newest page first and older messages on scroll', async ({ pages, baseURL }) => {
    test.setTimeout(90_000);
    await seedMessages(baseURL, USERS.bob, 'alice', 65);
    // The sender's view: nothing unread, so the chat opens at the bottom.
    const page = await pages.as(USERS.bob);
    await gotoApp(page);
    await openChat(page, 'alice');

    const texts = () =>
      page.getByTestId('message-text').evaluateAll((els) => els.map((e) => e.textContent));
    await expect(page.getByTestId('message')).toHaveCount(50);
    expect((await texts()).at(-1)).toBe('seed 65');
    expect((await texts())[0]).toBe('seed 16');

    const list = page.getByTestId('message-list');
    await list.evaluate((el) => (el.scrollTop = 0));
    await expect(page.getByTestId('message')).toHaveCount(65);
    expect((await texts())[0]).toBe('seed 1');
    // The previously first message is still near the viewport (scroll position preserved).
    const top = await list.evaluate((el) => el.scrollTop);
    expect(top).toBeGreaterThan(0);
  });

  test('65 unread: the divider lands on the first unread message across pages', async ({
    pages,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await seedMessages(baseURL, USERS.bob, 'alice', 65);
    const page = await pages.as(USERS.alice);
    await gotoApp(page);
    await expect(contact(page, 'bob').getByTestId('unread-badge')).toHaveText('65');
    await openChat(page, 'bob');
    const divider = page.getByTestId('unread-separator');
    await expect(divider).toHaveText('65 unread messages');
    // Opening at the divider (top of the first page) pulls in the older page.
    await expect(page.getByTestId('message')).toHaveCount(65);
    const next = divider.locator('xpath=following-sibling::*[1]');
    await expect(next.getByTestId('message-text')).toHaveText('seed 1');
  });

  test('new messages while scrolled up show a jump-to-bottom button', async ({
    pages,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    await seedMessages(baseURL, USERS.bob, 'alice', 40);
    const page = await pages.as(USERS.alice, { viewport: { width: 1280, height: 600 } });
    await gotoApp(page);
    await openChat(page, 'bob');
    await expect(page.getByTestId('message')).toHaveCount(40);
    const list = page.getByTestId('message-list');
    await list.evaluate((el) => (el.scrollTop = 0));
    await seedMessages(baseURL, USERS.bob, 'alice', 2, 'late');
    await expect(page.getByTestId('scroll-to-bottom')).toBeVisible();
    await page.getByTestId('scroll-to-bottom').click();
    await expect
      .poll(() => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThan(40);
    await expect(page.getByTestId('scroll-to-bottom')).toBeHidden();
  });
});

test.describe('resilience', () => {
  test('shows a reconnecting banner while offline and recovers', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'bob');
    await alice.context().setOffline(true);
    await expect(alice.getByTestId('connection-banner')).toBeVisible({ timeout: 15_000 });
    await alice.context().setOffline(false);
    await expect(alice.getByTestId('connection-banner')).toBeHidden({ timeout: 20_000 });
    await send(alice, 'back online');
    await expect(alice.locator('[data-testid="message"][data-author="me"]').last()).toHaveAttribute(
      'data-status',
      /sent|delivered|read/,
    );
  });
});

test.describe('accessibility', () => {
  for (const [name, setup] of [
    [
      'login page',
      async (pages) => {
        const p = await pages.as(null);
        await p.goto('/login.html');
        await expect(p.getByTestId('google-signin-button')).toBeVisible();
        return p;
      },
    ],
    [
      'app with an open chat',
      async (pages) => {
        const p = await pages.as(USERS.alice);
        await gotoApp(p);
        await openChat(p, 'buddy-ai');
        await send(p, 'hello');
        await expect(p.locator('[data-author="ai"]')).toHaveCount(1);
        return p;
      },
    ],
  ]) {
    for (const scheme of ['light', 'dark']) {
      test(`${name} has no serious axe violations (${scheme})`, async ({ pages }) => {
        const page = await setup(pages);
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
        await page.waitForTimeout(400);
        const results = await new AxeBuilder({ page }).analyze();
        const serious = results.violations.filter((v) =>
          ['serious', 'critical'].includes(v.impact),
        );
        expect(
          serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
        ).toEqual([]);
      });
    }
  }
});
