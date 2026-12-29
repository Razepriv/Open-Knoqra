import { expect, test } from '@playwright/test';
import { addContact, openFromList } from './contact-helpers';
import { HAS_EDITION_PAGES } from './edition';
import { signIn, signUp } from './session';

const primary = (page: import('@playwright/test').Page) =>
  page.getByRole('navigation', { name: 'Primary' });

test('every rail link is present, navigates and marks the current page', async ({ page }) => {
  await signUp(page);
  const rail = primary(page);
  await expect(rail.getByRole('link', { name: 'Today' })).toHaveAttribute('aria-current', 'page');

  const pages = [
    { name: 'Inbox', path: '/inbox' },
    { name: 'Calls', path: '/calls' },
    { name: 'Contacts', path: '/contacts' },
    { name: 'Usage', path: '/usage' },
    { name: 'Numbers', path: '/numbers' },
    { name: 'Power dialer', path: '/dialer' },
  ];
  for (const { name, path } of pages) {
    await rail.getByRole('link', { name }).click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(rail.getByRole('link', { name })).toHaveAttribute('aria-current', 'page');
    await expect(rail.getByRole('link', { name: 'Today' })).not.toHaveAttribute('aria-current');
  }
  // Settings is built on another branch, but it has its place in the rail.
  await expect(rail.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings');
});

test('every page in the shell names itself in the tab title', async ({ page }) => {
  await signUp(page);
  await expect(page).toHaveTitle('Today · KNOQRA');
  const pages = [
    { name: 'Inbox', title: 'Inbox · KNOQRA' },
    { name: 'Calls', title: 'Calls · KNOQRA' },
    { name: 'Contacts', title: 'Contacts · KNOQRA' },
    { name: 'Usage', title: 'Usage · KNOQRA' },
    { name: 'Numbers', title: 'Numbers · KNOQRA' },
  ];
  for (const { name, title } of pages) {
    await primary(page).getByRole('link', { name }).click();
    await expect(page).toHaveTitle(title);
  }
  await primary(page).getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveTitle('Settings · KNOQRA');
  await page.goto('/contacts/import');
  await expect(page).toHaveTitle('Import contacts · KNOQRA');
  for (const { path, title } of [
    { path: '/tasks', title: 'Tasks · KNOQRA' },
    // KNOQRA Cloud's pages name themselves through the Desk extension point. The admin pages
    // answer 403 to this account, but the tab still says which page it is.
    ...(HAS_EDITION_PAGES
      ? [
          { path: '/companies', title: 'Companies · KNOQRA' },
          { path: '/deals', title: 'Deals · KNOQRA' },
          { path: '/rates', title: 'Call rates · KNOQRA' },
          { path: '/admin', title: 'Admin · KNOQRA' },
        ]
      : []),
    { path: '/no-such-page', title: 'Page not found · KNOQRA' },
  ]) {
    await page.goto(path);
    await expect(page, path).toHaveTitle(title);
  }
  // A contact's page names the kind of page, never the person: the tab title is seen by anyone
  // who looks at the screen, the taskbar or the browser's history.
  await page.goto('/contacts');
  await addContact(page, { name: 'Tabitha Private', phone: '+12025550186' });
  await openFromList(page, 'Tabitha Private');
  await expect(page).toHaveTitle('Contact · KNOQRA');
  await page.goto('/settings');
  // Leaving the shell must not leave the last page's name on the sign-in tab: it names itself.
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/sign-in/);
  await expect(page).toHaveTitle('Sign in · KNOQRA');
});

test('the pages that were stubs now open their feature', async ({ page }) => {
  await signUp(page);
  await primary(page).getByRole('link', { name: 'Calls' }).click();
  await expect(page.getByRole('region', { name: 'Dialer' })).toBeVisible();
  await primary(page).getByRole('link', { name: 'Usage' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Usage' })).toBeAttached();
  await expect(page.getByRole('heading', { level: 2, name: 'Ledger' })).toBeVisible();
  await primary(page).getByRole('link', { name: 'Numbers' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Numbers' })).toBeVisible();
  await expect(page.getByText(/opens in M\d/)).toHaveCount(0);
});

test('the rail is reachable by keyboard and a skip link jumps to the content', async ({ page }) => {
  await signUp(page);
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main#main')).toBeFocused();
});

test('the user menu shows the account and signs out', async ({ page }) => {
  const { email } = await signUp(page, { name: 'Ana Silva' });
  await page.getByRole('button', { name: 'Account menu' }).click();
  await expect(page.getByRole('menu')).toContainText('Ana Silva');
  await expect(page.getByRole('menu')).toContainText(email);
  await expect(page.getByRole('menuitem', { name: 'Settings' })).toHaveAttribute(
    'href',
    '/settings',
  );
  // Help opens beside the Desk, so a call or a draft is not lost.
  const help = page.getByRole('menuitem', { name: 'Help (opens in a new tab)' });
  await expect(help).toHaveAttribute('href', 'https://knoqra.app/help/');
  await expect(help).toHaveAttribute('target', '_blank');
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/sign-in/);
});

test('the theme comes from the server: it survives a reload and a fresh sign-in', async ({
  page,
  browser,
}) => {
  const { email } = await signUp(page);
  const toggle = page.getByRole('button', { name: /^Theme:/ });
  await expect(toggle).toHaveAccessibleName('Theme: system. Switch to light');
  const isSave = (r: import('@playwright/test').Response) =>
    r.url().endsWith('/api/v1/me/prefs') && r.request().method() === 'PATCH';
  const first = page.waitForResponse(isSave);
  await toggle.click(); // system → light
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await first; // one save at a time: the next press is taken once this one has finished
  await expect(toggle).toHaveAttribute('aria-busy', 'false');
  const saved = page.waitForResponse(isSave);
  await toggle.click(); // light → dark
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect((await saved).status()).toBe(200);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  // A fresh browser context has no localStorage, so only the server can say "dark".
  const fresh = await browser.newContext();
  try {
    const other = await fresh.newPage();
    await signIn(other, email);
    await expect(other.locator('html')).toHaveAttribute('data-theme', 'dark');
  } finally {
    await fresh.close();
  }
});

test('at full width the context ribbon sits beside the page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signUp(page);
  await expect(page.getByRole('complementary', { name: 'Workspace' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open context' })).toHaveCount(0);
});

test('at 1100px the ribbon moves into a drawer opened from the top bar', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await signUp(page);
  await expect(page.getByRole('complementary', { name: 'Workspace' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open context' }).click();
  const drawer = page.getByRole('dialog', { name: 'Workspace' });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open context' })).toBeFocused();
});

test('at 800px the rail becomes a bottom bar', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 800 });
  await signUp(page);
  // Today is taller than the window and the bar sticks to its bottom edge while scrolling, so
  // compare where it rests at the end of the page, below the content.
  await expect(page.getByRole('img', { name: /outcomes today/ })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const rail = await primary(page).boundingBox();
  const main = await page.locator('main#main').boundingBox();
  if (!rail || !main) throw new Error('rail or main is not laid out');
  expect(rail.width).toBeGreaterThan(rail.height * 4);
  expect(rail.y).toBeGreaterThanOrEqual(main.y + main.height - 1);
});

test('on a 320px phone More opens the edition pages and Settings from the keyboard', async ({
  page,
}) => {
  test.skip(!HAS_EDITION_PAGES, 'this edition adds no pages of its own to the rail');
  await page.setViewportSize({ width: 320, height: 640 });
  await signUp(page);
  const rail = primary(page);
  // The bar keeps seven items: the six core pages, then More in the place of Settings.
  await expect(rail.getByRole('link', { name: 'Settings' })).toBeHidden();
  const more = rail.getByRole('button', { name: 'More' });
  await expect(more).toBeVisible();
  const box = await more.boundingBox();
  if (!box) throw new Error('More is not laid out');
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(box.width).toBeGreaterThanOrEqual(37);

  // From More on, keys only: open the sheet, close it, open it again and go to Companies.
  await more.focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog', { name: 'More' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Close More' })).toBeFocused();
  for (const name of ['Power dialer', 'Companies', 'Deals', 'Settings']) {
    const link = sheet.getByRole('link', { name });
    await expect(link).toBeVisible();
    const size = await link.boundingBox();
    expect(size?.height, `${name} is a full tap target`).toBeGreaterThanOrEqual(44);
    expect((size?.x ?? 0) + (size?.width ?? 0)).toBeLessThanOrEqual(320);
  }
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(more).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(sheet.getByRole('button', { name: 'Close More' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(sheet.getByRole('link', { name: 'Power dialer' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(sheet.getByRole('link', { name: 'Companies' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/companies$/);
  await expect(page).toHaveTitle('Companies · KNOQRA');
  await expect(sheet).toHaveCount(0);

  // From 1024px the column lists the pages and has no More. A sheet open as the window grows
  // closes, and focus moves to the column's link for this page.
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(sheet).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(sheet).toHaveCount(0);
  await expect(more).toBeHidden();
  const companies = rail.getByRole('link', { name: 'Companies' });
  await expect(companies).toHaveAttribute('aria-current', 'page');
  await expect(companies).toBeFocused();
});

test('signing out clears the cached theme so the next visitor starts from the system', async ({
  page,
}) => {
  await signUp(page);
  await page.getByRole('button', { name: /^Theme:/ }).click(); // system → light
  expect(await page.evaluate(() => localStorage.getItem('knoqra.theme'))).toBe('light');
  await page.getByRole('button', { name: 'Account menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/sign-in/);
  expect(await page.evaluate(() => localStorage.getItem('knoqra.theme'))).toBeNull();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme');
});

test('two quick presses of the theme toggle end on the theme the server saved', async ({
  page,
}) => {
  await signUp(page);
  // A slow save makes the second press land while the first is still in flight.
  let saves = 0;
  await page.route('**/api/v1/me/prefs', async (route) => {
    if (route.request().method() === 'PATCH') {
      saves += 1;
      await new Promise((r) => setTimeout(r, 700));
    }
    await route.continue();
  });
  const toggle = page.getByRole('button', { name: /^Theme:/ });
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/me/prefs') && r.request().method() === 'PATCH',
  );
  await toggle.click();
  await toggle.click();
  await saved;
  await page.waitForTimeout(1500); // let any second save finish too
  // One save at a time: the second press waits for the first instead of racing it.
  expect(saves).toBe(1);
  const applied = await page.locator('html').getAttribute('data-theme');
  await page.unroute('**/api/v1/me/prefs');
  await page.reload();
  // Whatever is on screen is what the server holds.
  if (applied) await expect(page.locator('html')).toHaveAttribute('data-theme', applied);
  else await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  await expect(toggle).toHaveAccessibleName(new RegExp(`^Theme: ${applied ?? 'system'}.`));
});

test('the context drawer closes when the window grows wide and stays closed after', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await signUp(page);
  await page.getByRole('button', { name: 'Open context' }).click();
  await expect(page.getByRole('dialog', { name: 'Workspace' })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: 'Workspace' })).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(page.getByRole('button', { name: 'Open context' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});
