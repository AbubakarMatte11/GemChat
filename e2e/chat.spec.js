const { test, expect, USERS, gotoApp, openChat, send, contact } = require('./fixtures');

const mine = (page) => page.locator('[data-testid="message"][data-author="me"]');
const theirs = (page) => page.locator('[data-testid="message"][data-author="peer"]');
const ai = (page) => page.locator('[data-testid="message"][data-author="ai"]');

test.describe('contacts sidebar', () => {
  test('lists Buddy first, then other users, never yourself', async ({ pages }) => {
    const page = await pages.as(USERS.alice);
    await gotoApp(page);
    const ids = await page
      .getByTestId('contact-item')
      .evaluateAll((els) => els.map((el) => el.dataset.peerId));
    expect(ids[0]).toBe('buddy-ai');
    expect(ids).toContain('bob');
    expect(ids).toContain('carol');
    expect(ids).not.toContain('alice');
    await expect(page.getByTestId('welcome-screen')).toBeVisible();
  });

  test('search filters contacts and shows an empty state', async ({ pages }) => {
    const page = await pages.as(USERS.alice);
    await gotoApp(page);
    await page.getByTestId('search-input').fill('car');
    await expect(contact(page, 'carol')).toBeVisible();
    await expect(contact(page, 'bob')).toBeHidden();
    await page.getByTestId('search-input').fill('bob@example');
    await expect(contact(page, 'bob')).toBeVisible();
    await page.getByTestId('search-input').fill('zzzz-no-match');
    await expect(page.getByTestId('contacts-empty')).toBeVisible();
    await page.getByTestId('search-clear').click();
    await expect(page.getByTestId('search-input')).toHaveValue('');
    await expect(contact(page, 'bob')).toBeVisible();
  });

  test('presence follows the peer coming online and going offline', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await expect(contact(alice, 'bob').getByTestId('presence-dot')).toHaveAttribute(
      'data-online',
      'false',
    );
    await openChat(alice, 'bob');

    const bob = await pages.as(USERS.bob);
    await gotoApp(bob);
    await expect(contact(alice, 'bob').getByTestId('presence-dot')).toHaveAttribute(
      'data-online',
      'true',
    );
    await expect(alice.getByTestId('chat-peer-status')).toHaveText('online');

    await bob.context().close();
    await expect(contact(alice, 'bob').getByTestId('presence-dot')).toHaveAttribute(
      'data-online',
      'false',
    );
    await expect(alice.getByTestId('chat-peer-status')).toContainText('last seen');
  });
});

test.describe('messaging between two people', () => {
  test('delivers in real time with sent → delivered → read receipts', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    const bob = await pages.as(USERS.bob);
    await gotoApp(alice);
    await gotoApp(bob);

    await openChat(alice, 'bob');
    await send(alice, 'Hi Bob! 👋');
    const sent = mine(alice).last();
    await expect(sent.getByTestId('message-text')).toHaveText('Hi Bob! 👋');
    await expect(alice.getByTestId('composer-input')).toHaveValue('');

    // Bob is online but hasn't opened the chat: delivered, unread badge for Bob.
    await expect(sent).toHaveAttribute('data-status', 'delivered');
    await expect(contact(bob, 'alice').getByTestId('unread-badge')).toHaveText('1');
    await expect(contact(bob, 'alice').getByTestId('contact-preview')).toContainText('Hi Bob!');
    await expect(bob).toHaveTitle(/^\(1\)/);

    // Bob opens the chat: read.
    await openChat(bob, 'alice');
    await expect(theirs(bob).last().getByTestId('message-text')).toHaveText('Hi Bob! 👋');
    await expect(sent).toHaveAttribute('data-status', 'read');
    await expect(contact(bob, 'alice').getByTestId('unread-badge')).toHaveCount(0);
    await expect(bob).not.toHaveTitle(/^\(\d+\)/);

    // Reply arrives while Alice has the chat open → read immediately.
    await send(bob, 'Hey Alice');
    await expect(theirs(alice).last().getByTestId('message-text')).toHaveText('Hey Alice');
    await expect(mine(bob).last()).toHaveAttribute('data-status', 'read');
    await expect(contact(alice, 'bob').getByTestId('contact-preview')).toContainText('Hey Alice');
  });

  test('opening a chat shows an "N unread messages" divider until you reply', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    const bob = await pages.as(USERS.bob);
    await gotoApp(alice);
    await gotoApp(bob);
    await openChat(bob, 'alice');
    await send(bob, 'first');
    await openChat(alice, 'bob');
    await expect(theirs(alice)).toHaveCount(1);
    await expect(alice.getByTestId('unread-separator')).toHaveText('1 unread message');

    // Alice moves to another chat; three messages arrive from Bob.
    await openChat(alice, 'carol');
    for (const text of ['one', 'two', 'three']) await send(bob, text);
    await expect(contact(alice, 'bob').getByTestId('unread-badge')).toHaveText('3');

    await openChat(alice, 'bob');
    const divider = alice.getByTestId('unread-separator');
    await expect(divider).toHaveText('3 unread messages');
    const next = divider.locator('xpath=following-sibling::*[1]');
    await expect(next.getByTestId('message-text')).toHaveText('one');
    await expect(contact(alice, 'bob').getByTestId('unread-badge')).toHaveCount(0);

    // A message arriving while the chat is open does not move or recount the divider.
    await send(bob, 'four');
    await expect(theirs(alice)).toHaveCount(5);
    await expect(divider).toHaveText('3 unread messages');
    await expect(next.getByTestId('message-text')).toHaveText('one');

    // Replying clears it.
    await send(alice, 'reply');
    await expect(divider).toHaveCount(0);
  });

  test('messages sent while the peer is offline are delivered when they connect', async ({
    pages,
  }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'carol');
    await send(alice, 'Are you there?');
    await expect(mine(alice).last()).toHaveAttribute('data-status', 'sent');

    const carol = await pages.as(USERS.carol);
    await gotoApp(carol);
    await expect(mine(alice).last()).toHaveAttribute('data-status', 'delivered');
    await expect(contact(carol, 'alice').getByTestId('unread-badge')).toHaveText('1');
  });

  test('history survives a reload and the sender sees it from another tab', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'bob');
    await send(alice, 'first');
    await send(alice, 'second\nwith a newline');
    await expect(mine(alice)).toHaveCount(2);
    await expect(mine(alice).last()).toHaveAttribute('data-status', 'sent');

    // Second tab of the same user receives new messages live.
    const aliceTab2 = await alice.context().newPage();
    await gotoApp(aliceTab2);
    await openChat(aliceTab2, 'bob');
    await expect(mine(aliceTab2)).toHaveCount(2);
    await send(alice, 'third');
    await expect(mine(aliceTab2)).toHaveCount(3);
    await expect(mine(aliceTab2).last().getByTestId('message-text')).toHaveText('third');

    await alice.reload();
    await gotoApp(alice);
    await openChat(alice, 'bob');
    await expect(mine(alice)).toHaveCount(3);
    await expect(mine(alice).nth(1).getByTestId('message-text')).toHaveText(
      'second\nwith a newline',
    );
    await expect(alice.getByTestId('date-separator').first()).toHaveText('Today');
  });

  test('typing indicator shows for the peer and clears after sending', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    const bob = await pages.as(USERS.bob);
    await gotoApp(alice);
    await gotoApp(bob);
    await openChat(alice, 'bob');
    await openChat(bob, 'alice');

    await bob.getByTestId('composer-input').pressSequentially('typing…', { delay: 30 });
    await expect(alice.getByTestId('typing-indicator')).toBeVisible();
    await expect(alice.getByTestId('chat-peer-status')).toContainText('typing');
    await bob.getByTestId('composer-input').press('Enter');
    await expect(alice.getByTestId('typing-indicator')).toBeHidden();
  });

  test('composer: Shift+Enter adds a newline, empty messages cannot be sent', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'bob');
    const input = alice.getByTestId('composer-input');
    await expect(alice.getByTestId('send-button')).toBeDisabled();
    await input.fill('   ');
    await expect(alice.getByTestId('send-button')).toBeDisabled();
    await input.press('Enter');
    await expect(mine(alice)).toHaveCount(0);

    await input.fill('line one');
    await input.press('Shift+Enter');
    await input.pressSequentially('line two');
    await expect(input).toHaveValue('line one\nline two');
    await alice.getByTestId('send-button').click();
    await expect(mine(alice).last().getByTestId('message-text')).toHaveText('line one\nline two');
  });

  test('long messages show a counter and are capped at 4000 characters', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'bob');
    const input = alice.getByTestId('composer-input');
    await input.fill('x'.repeat(3990));
    await expect(alice.getByTestId('char-counter')).toBeVisible();
    await input.fill('x'.repeat(4100));
    const value = await input.inputValue();
    // Either the textarea enforces maxlength or the send button refuses to send.
    if (value.length > 4000) await expect(alice.getByTestId('send-button')).toBeDisabled();
    else expect(value.length).toBe(4000);
  });
});

test.describe('security', () => {
  test('message content is rendered as text, never as HTML', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    const bob = await pages.as(USERS.bob);
    await gotoApp(alice);
    await gotoApp(bob);
    await openChat(alice, 'bob');
    await openChat(bob, 'alice');

    const payload = `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>"><b>bold</b>`;
    await send(alice, payload);
    const received = theirs(bob).last();
    await expect(received.getByTestId('message-text')).toHaveText(payload);
    await expect(received.locator('img, script, b')).toHaveCount(0);
    expect(await bob.evaluate(() => window.__xss)).toBeUndefined();
    expect(await alice.evaluate(() => window.__xss)).toBeUndefined();
  });

  test('only http(s) links are clickable', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'bob');
    await send(alice, 'see https://example.com/path?a=1 and javascript:alert(1)');
    const link = mine(alice).last().locator('a');
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute('href', 'https://example.com/path?a=1');
    await expect(link).toHaveAttribute('rel', /noopener/);
  });
});

test.describe('Buddy AI', () => {
  test('the Buddy conversation always replies, with a typing indicator', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'buddy-ai');
    await expect(alice.getByTestId('chat-peer-name')).toHaveText(/Buddy/);
    await send(alice, 'Explain **bold** and `code`');
    await expect(alice.getByTestId('typing-indicator')).toBeVisible();
    const reply = ai(alice).last();
    await expect(reply).toContainText('Buddy (mock) reply');
    // Buddy replies are markdown.
    await expect(reply.locator('strong')).toHaveText('bold');
    await expect(reply.locator('code')).toHaveText('code');
    await expect(alice.getByTestId('typing-indicator')).toBeHidden();
    await expect(mine(alice).last()).toHaveAttribute('data-status', 'read');
  });

  test('markdown from the AI cannot inject HTML or script links', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'buddy-ai');
    await send(alice, '<img src=x onerror="window.__xss=1"> [click](javascript:window.__xss=2)');
    const reply = ai(alice).last();
    await expect(reply).toContainText('Buddy (mock) reply');
    await expect(reply.locator('img, script')).toHaveCount(0);
    await expect(reply.locator('a[href^="javascript:"]')).toHaveCount(0);
    expect(await alice.evaluate(() => window.__xss)).toBeUndefined();
  });

  test('@buddy in a two-person chat answers both participants', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    const bob = await pages.as(USERS.bob);
    await gotoApp(alice);
    await gotoApp(bob);
    await openChat(alice, 'bob');
    await openChat(bob, 'alice');

    await send(alice, 'hello @buddy (should not trigger)');
    await send(alice, '@buddy what is 2+2?');
    await expect(ai(alice)).toHaveCount(1);
    await expect(ai(bob)).toHaveCount(1);
    await expect(ai(bob).last()).toContainText('what is 2+2?');
  });

  test('AI failures surface as a toast instead of a message', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await openChat(alice, 'buddy-ai');
    await send(alice, 'please fail now');
    await expect(alice.getByTestId('toast').last()).toBeVisible();
    await alice.waitForTimeout(800);
    await expect(ai(alice)).toHaveCount(0);
  });

  test('the welcome screen button opens Buddy', async ({ pages }) => {
    const alice = await pages.as(USERS.alice);
    await gotoApp(alice);
    await alice.getByTestId('welcome-buddy-button').click();
    await expect(alice.getByTestId('chat-peer-name')).toHaveText(/Buddy/);
    await expect(alice.getByTestId('composer-input')).toBeFocused();
  });
});
