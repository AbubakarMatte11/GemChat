const { test, expect, USERS, gotoApp } = require('./fixtures');

test.describe('authentication', () => {
  test('signed-out visitors are sent to the login page', async ({ pages }) => {
    const page = await pages.as(null);
    await page.goto('/');
    await expect(page).toHaveURL(/\/login(\.html)?$/);
    await expect(page.getByTestId('google-signin-button')).toBeVisible();
  });

  test('signing in with Google opens the app', async ({ pages }) => {
    const page = await pages.as(null);
    await page.addInitScript((u) => (window.__MOCK_NEXT_USER__ = u), USERS.alice);
    await page.goto('/login.html');
    await page.getByTestId('google-signin-button').click();
    await expect(page).toHaveURL(/\/$|\/index\.html$/);
    await expect(page.getByTestId('current-user-name')).toHaveText('Alice Johnson');
  });

  test('a signed-in user visiting the login page is redirected to the app', async ({ pages }) => {
    const page = await pages.as(USERS.alice);
    await page.goto('/login.html');
    await expect(page.getByTestId('app')).toBeVisible();
  });

  test('sign-in errors are shown inline, cancelled popups are silent', async ({ pages }) => {
    const page = await pages.as(null);
    await page.goto('/login.html');

    await page.evaluate(() => (window.__MOCK_SIGNIN_ERROR__ = 'auth/popup-closed-by-user'));
    await page.getByTestId('google-signin-button').click();
    await expect(page.getByTestId('google-signin-button')).toBeEnabled();
    await expect(page.getByTestId('login-error')).toBeHidden();

    await page.evaluate(() => (window.__MOCK_SIGNIN_ERROR__ = 'auth/network-request-failed'));
    await page.getByTestId('google-signin-button').click();
    await expect(page.getByTestId('login-error')).toBeVisible();
    await expect(page.getByTestId('login-error')).not.toBeEmpty();
    await expect(page.getByTestId('google-signin-button')).toBeEnabled();
  });

  test('signing out returns to the login page and clears the session', async ({ pages }) => {
    const page = await pages.as(USERS.alice);
    await gotoApp(page);
    await page.getByTestId('open-profile').click();
    const drawer = page.getByTestId('profile-drawer');
    await expect(drawer).toBeVisible();
    await expect(page.getByTestId('profile-name')).toHaveText('Alice Johnson');
    await expect(page.getByTestId('profile-email')).toHaveText('alice@example.com');
    await page.getByTestId('sign-out').click();
    await expect(page).toHaveURL(/\/login(\.html)?$/);
    await page.goto('/');
    await expect(page).toHaveURL(/\/login(\.html)?$/);
  });

  test('a rejected token never shows the app with live data', async ({ pages }) => {
    const page = await pages.as(USERS.alice);
    await page.addInitScript(() => (window.__MOCK_BAD_TOKEN__ = true));
    await page.goto('/');
    // The client retries once with a refreshed token, then signs out.
    await expect(page).toHaveURL(/\/login(\.html)?$/, { timeout: 15_000 });
  });
});

test.describe('local demo sign-in (mock mode)', () => {
  test('pick a demo user, and use a second tab as someone else', async ({ pages }) => {
    const page = await pages.as(null);
    await page.goto('/login.html');
    await page.getByTestId('google-signin-button').click();
    const dialog = page.getByRole('dialog', { name: 'Local demo sign-in' });
    await expect(dialog).toBeVisible();

    // Cancelling is silent and leaves the button usable.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId('login-error')).toBeHidden();

    await page.getByTestId('google-signin-button').click();
    await page.getByRole('button', { name: /Alice Johnson/ }).click();
    await expect(page.getByTestId('current-user-name')).toHaveText('Alice Johnson');

    // Each tab keeps its own demo user.
    const tab2 = await page.context().newPage();
    await tab2.goto('/login.html');
    await tab2.getByTestId('google-signin-button').click();
    await tab2.getByRole('button', { name: /Bob Smith/ }).click();
    await expect(tab2.getByTestId('current-user-name')).toHaveText('Bob Smith');
    await page.reload();
    await expect(page.getByTestId('current-user-name')).toHaveText('Alice Johnson');
  });
});
