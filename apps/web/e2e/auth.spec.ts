import { expect, test } from '@playwright/test';
import { TWO_FACTOR_PENDING_KEY, TWO_FACTOR_PENDING_MS } from '../src/lib/two-factor';
import { HAS_EDITION_PAGES } from './edition';
import { SIGNED_UP } from './session';

test('sign up lands on home with personal workspace, then sign out and back in', async ({
  page,
}) => {
  const email = `e2e+${Date.now()}@example.test`;
  await page.goto('/sign-up');
  await page.getByLabel('Name').fill('Ana Silva');
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await page.getByLabel('Password').fill('correct-horse-battery');
  await page.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(
    page.getByRole('heading', { name: /Good (morning|afternoon|evening), Ana/ }),
  ).toBeVisible(SIGNED_UP);
  // Ruling R5: the DOM text stays natural; CSS renders it in caps.
  await expect(page.getByText(/ana silva's workspace/i)).toBeVisible();
  // Sign out now lives in the account menu of the shell's top bar.
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/sign-in/);
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await page.getByLabel('Password').fill('wrong-password-123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText("That email and password don't match.")).toBeVisible();
});

test('protected home redirects to sign-in', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/sign-in/);
});

test('showcase renders the component kit and the theme toggle sets data-theme', async ({
  page,
}) => {
  await page.goto('/showcase');
  await expect(page.getByRole('heading', { name: 'Component kit' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Primary' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Switch to dark' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Switch to light' })).toBeVisible();
});

async function signUp(page: import('@playwright/test').Page) {
  await page.goto('/sign-up');
  await page.getByLabel('Name').fill('Ana Silva');
  await page
    .getByRole('textbox', { name: 'Email', exact: true })
    .fill(`e2e+${Date.now()}@example.test`);
  await page.getByLabel('Password').fill('correct-horse-battery');
  await page.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(
    page.getByRole('heading', { name: /Good (morning|afternoon|evening), Ana/ }),
  ).toBeVisible(SIGNED_UP);
}

test('an unreachable API shows an outage state with retry instead of signing the user out', async ({
  page,
}) => {
  await signUp(page);
  await page.route('**/api/auth/get-session', (route) => route.abort('connectionrefused'));
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: "We can't reach KNOQRA right now" }),
  ).toBeVisible();
  await expect(page).not.toHaveURL(/sign-in/);

  await page.unroute('**/api/auth/get-session');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(
    page.getByRole('heading', { name: /Good (morning|afternoon|evening), Ana/ }),
  ).toBeVisible();
});

test('a 401 from the API sends the user to sign-in', async ({ page }) => {
  await signUp(page);
  // The first session check passes, so Home renders; every later one says "signed out".
  let checks = 0;
  await page.route('**/api/auth/get-session', (route) => {
    checks += 1;
    return checks === 1
      ? route.continue()
      : route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
  });
  await page.route('**/api/v1/me', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ data: null, error: { code: 'unauthorized', message: 'Sign in.' } }),
    }),
  );
  await page.goto('/');
  await expect(page).toHaveURL(/sign-in/);
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('a 401 from the API while the session is still good keeps the user signed in', async ({
  page,
}) => {
  await signUp(page);
  // A fresh page, so only its own requests meet the route below.
  await page.goto('about:blank');
  // As for a request sent with the cookie two-factor is replacing: /api/v1/me answers 401 once,
  // and the session check, left alone, finds the user still signed in.
  let meRequests = 0;
  await page.route('**/api/v1/me', (route) => {
    meRequests += 1;
    if (meRequests > 1) return route.continue();
    return route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ data: null, error: { code: 'unauthorized', message: 'Sign in.' } }),
    });
  });
  await page.goto('/');
  // The Desk's 401 handler asks the server, hears the session is good, and fetches again.
  await expect.poll(() => meRequests).toBeGreaterThan(1);
  await expect(
    page.getByRole('heading', { name: /Good (morning|afternoon|evening), Ana/ }),
  ).toBeVisible();
  await expect(page).not.toHaveURL(/sign-in/);
});

test('field errors are announced through a polite live region', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const region = page.locator('[aria-live="polite"]').filter({ hasText: 'Enter an email address' });
  await expect(region).toBeVisible();
});

test('an expired session is explained on the sign-in page', async ({ page }) => {
  await page.goto('/sign-in?expired=true');
  const notice = page.getByRole('status').filter({ hasText: 'Your session ended' });
  await expect(notice).toHaveText('Your session ended. Sign in again to continue.');
  await expect(notice).toHaveAttribute('aria-live', 'polite');
  await page.goto('/sign-in');
  await expect(page.getByText('Your session ended')).toHaveCount(0);
});

test('a failed API request shows the outage state, then recovers on retry', async ({ page }) => {
  await signUp(page);
  await page.route('**/api/v1/me', (route) => route.abort('connectionrefused'));
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: "We can't reach KNOQRA right now" }),
  ).toBeVisible();
  await page.unroute('**/api/v1/me');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(
    page.getByRole('heading', { name: /Good (morning|afternoon|evening), Ana/ }),
  ).toBeVisible();
});

test('every signed-out page and the not-found screen name themselves in the tab title', async ({
  page,
}) => {
  const pages = [
    { path: '/sign-in', title: 'Sign in · KNOQRA' },
    { path: '/sign-up', title: 'Create an account · KNOQRA' },
    { path: '/forgot-password', title: 'Reset your password · KNOQRA' },
    { path: '/reset-password?token=e2e-title-token', title: 'Choose a new password · KNOQRA' },
    { path: '/confirm-email', title: 'Confirm your email · KNOQRA' },
    { path: '/showcase', title: 'Component kit · KNOQRA' },
    { path: '/no-such-page', title: 'Page not found · KNOQRA' },
    // KNOQRA Cloud's public pages get theirs through the Desk extension point.
    ...(HAS_EDITION_PAGES
      ? [
          { path: '/web-link', title: 'Finish setting up · KNOQRA' },
          { path: '/invite/not-a-real-invitation', title: 'Team invitation · KNOQRA' },
        ]
      : []),
  ];
  for (const { path, title } of pages) {
    await page.goto(path);
    await expect(page, path).toHaveTitle(title);
  }
  // Moving between pages in the app changes it too, without a reload.
  await page.goto('/sign-in');
  await page.getByRole('link', { name: 'Forgot password?' }).click();
  await expect(page).toHaveURL(/forgot-password/);
  await expect(page).toHaveTitle('Reset your password · KNOQRA');
});

test('/two-factor opened with no sign-in waiting for a code goes to sign in, keeping next', async ({
  page,
}) => {
  await page.goto('/two-factor');
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByText('Your password was right')).toHaveCount(0);
  await expect(page).toHaveTitle('Sign in · KNOQRA');

  await page.goto('/two-factor?next=%2Finbox');
  await expect(page).toHaveURL(/\/sign-in\?next=%2Finbox$/);
  // The redirect replaced the entry: Back goes to the sign-in before it, not through /two-factor
  // (which would end on /sign-in?next=%2Finbox again).
  await page.goBack();
  await expect(page).toHaveURL(/\/sign-in$/);
});

test('a code step the server has ended does not come back on a reload', async ({ page }) => {
  // As a password sign-in leaves it: this browser's note that the sign-in waits for its code.
  await page.goto('/sign-in');
  await page.evaluate(({ key, ms }) => localStorage.setItem(key, String(Date.now() + ms)), {
    key: TWO_FACTOR_PENDING_KEY,
    ms: TWO_FACTOR_PENDING_MS,
  });
  // Better Auth's answer once the pending sign-in is gone (timed out, or too many wrong codes).
  await page.route('**/api/auth/two-factor/verify-totp', (route) =>
    route.fulfill({
      status: 401,
      json: { code: 'INVALID_TWO_FACTOR_COOKIE', message: 'Invalid two factor cookie' },
    }),
  );
  await page.goto('/two-factor');
  await page.getByLabel('Authentication code').fill('123456');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByText('That sign-in timed out. Go back and sign in again.')).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByText('Your password was right')).toHaveCount(0);
});

test('/two-factor opened while signed in goes to the Desk', async ({ page }) => {
  await signUp(page);
  await page.goto('/two-factor');
  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.getByRole('heading', { name: /Good (morning|afternoon|evening), Ana/ }),
  ).toBeVisible();
  await expect(page).toHaveTitle('Today · KNOQRA');
});
