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
