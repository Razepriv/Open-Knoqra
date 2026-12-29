import { expect, type Page, test } from '@playwright/test';
import { HAS_EDITION_PAGES } from './edition';
import { noteSignInWaitingForCode } from './session';

/**
 * Every link and button on the signed-out pages is big enough for a finger on a phone: at least
 * 24px tall and wide (WCAG 2.2, target size), and 44px tall where the layout allows. The small
 * text links ("Forgot password?", the footer's "Create an account", "Powered by KNOQRA") get a
 * taller tap area with no change to the layout (lib/ui-classes.ts, tapTarget), so no two targets
 * may overlap either.
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 800 };

/** Targets that stay under 44px on purpose, with the size they keep. */
const SMALLER: Readonly<Record<string, number>> = {
  // Links inside the terms checkbox's sentence: 24px, so they do not cover the lines around them.
  'Terms of Service': 24,
  'Privacy Policy': 24,
  // The round theme pill, the same 42px as in the Desk's top bar.
  'Switch to dark': 42,
  'Switch to light': 42,
};

interface Target {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AuthPage {
  path: string;
  /** Resolves once the page has drawn its links and buttons. */
  ready: (page: Page) => Promise<void>;
  /** Run before the page opens. */
  prepare?: (page: Page) => Promise<unknown>;
}

const visible = (page: Page, role: 'button' | 'link', name: string) =>
  expect(page.getByRole(role, { name, exact: true })).toBeVisible();

/** An open invitation as a signed-out visitor sees it: create an account, or sign in. */
const OPEN_INVITE = {
  workspaceName: 'Harbor Studio',
  email: 'invitee@example.com',
  role: 'member',
  status: 'open',
  signedIn: false,
  signedInEmailMatches: false,
};

const PAGES: readonly AuthPage[] = [
  { path: '/sign-in', ready: (page) => visible(page, 'button', 'Sign in') },
  { path: '/sign-up', ready: (page) => visible(page, 'button', 'Create account') },
  { path: '/forgot-password', ready: (page) => visible(page, 'button', 'Send reset link') },
  {
    path: '/reset-password?token=e2e-tap-token',
    ready: (page) => visible(page, 'button', 'Set new password'),
  },
  // A link with no token: the page explains and offers a new link.
  { path: '/reset-password', ready: (page) => visible(page, 'link', 'Request a new link') },
  {
    path: '/two-factor',
    prepare: noteSignInWaitingForCode,
    ready: (page) => visible(page, 'button', 'Verify'),
  },
  { path: '/confirm-email', ready: (page) => visible(page, 'link', 'Go to your desk') },
  {
    path: '/confirm-email?token=e2e-tap-token',
    ready: (page) => visible(page, 'button', 'Confirm my email'),
  },
  { path: '/no-such-page', ready: (page) => visible(page, 'link', 'Back to your desk') },
  ...(HAS_EDITION_PAGES
    ? [
        // KNOQRA Cloud's public pages: the app's sign-in link with no token, and a bad invitation.
        {
          path: '/web-link',
          ready: (page: Page) => visible(page, 'link', 'Sign in with your password'),
        },
        {
          path: '/invite/not-a-real-invitation',
          ready: (page: Page) =>
            expect(page.getByRole('heading', { level: 2 })).not.toHaveText(/^\s*$/),
        },
        // An open invitation: its two links sit one above the other, far enough apart.
        {
          path: '/invite/an-open-invitation-e2e',
          prepare: (page: Page) =>
            page.route('**/api/invite/an-open-invitation-e2e', (route) =>
              route.request().method() === 'GET'
                ? route.fulfill({ json: { data: OPEN_INVITE } })
                : route.fallback(),
            ),
          ready: (page: Page) => visible(page, 'link', 'I already have an account'),
        },
      ]
    : []),
];

/** Every visible link and button on the page, with its name and its box. */
async function targets(page: Page): Promise<Target[]> {
  return page.locator('a[href], button').evaluateAll((elements) =>
    elements.flatMap((element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (box.width === 0 || box.height === 0 || style.visibility === 'hidden') return [];
      const name = (
        element.getAttribute('aria-label') ??
        element.textContent?.replace(/\(opens in a new tab\)/, '') ??
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      return [{ name, x: box.x, y: box.y, width: box.width, height: box.height }];
    }),
  );
}

function overlap(a: Target, b: Target): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test.describe('tap targets on the signed-out pages at 375px', () => {
  test.use({ viewport: PHONE });

  for (const auth of PAGES) {
    test(`${auth.path}: every link and button is finger-sized, and none overlap`, async ({
      page,
    }) => {
      await auth.prepare?.(page);
      await page.goto(auth.path);
      await auth.ready(page);
      const found = await targets(page);
      expect(found.length, 'links and buttons found').toBeGreaterThan(0);
      for (const target of found) {
        const label = `${auth.path} "${target.name}" is ${target.width.toFixed(1)}x${target.height.toFixed(1)}`;
        expect(target.width, label).toBeGreaterThanOrEqual(24);
        expect(target.height, label).toBeGreaterThanOrEqual(SMALLER[target.name] ?? 44);
      }
      for (const [i, a] of found.entries()) {
        for (const b of found.slice(i + 1)) {
          expect(overlap(a, b), `${auth.path}: "${a.name}" overlaps "${b.name}"`).toBe(false);
        }
      }
    });
  }

  test('the links reported too small on 2026-12-05 are now 44px tall', async ({ page }) => {
    await page.goto('/sign-in');
    for (const name of ['Forgot password?', 'Create an account']) {
      const box = await page.getByRole('link', { name, exact: true }).boundingBox();
      expect(box?.height, name).toBeGreaterThanOrEqual(44);
    }
    const attribution = page.getByRole('link', { name: /^Powered by KNOQRA/ });
    expect((await attribution.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    // The attribution stays as it was: same text, same size, plainly visible.
    await expect(attribution).toBeVisible();
    await expect(attribution).toHaveCSS('font-size', '12px');
  });

  for (const path of ['/sign-in', '/sign-up', '/two-factor']) {
    test(`${path}: the bigger targets move nothing on the page`, async ({ page }) => {
      if (path === '/two-factor') await noteSignInWaitingForCode(page);
      await page.goto(path);
      await expect(
        page.getByRole('button', { name: /^(Sign in|Create account|Verify)$/ }),
      ).toBeVisible();
      // A web font that swaps in between the two measurements would move the text on its own.
      await page.evaluate(() =>
        document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(done))),
      );
      const layout = () =>
        page
          .locator('main input, main button[type="submit"], main p, main h2')
          .evaluateAll((elements) =>
            elements.map((element) => {
              const box = element.getBoundingClientRect();
              return [Math.round(box.x), Math.round(box.y), Math.round(box.height)];
            }),
          );
      const withTargets = await layout();
      // The same page with the tap targets' padding and margins taken away.
      await page.addStyleTag({
        content:
          '.kq-tap { padding-block: 0 !important; margin-block: 0 !important; display: revert !important; }',
      });
      expect(await layout()).toEqual(withTargets);
    });
  }
});

test.describe('on a touch screen wider than 640px', () => {
  // A phone turned sideways: too wide for the phone-width rule, so the touch rule does the work.
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });

  test('the small links are still 44px tall, and none overlap', async ({ page }) => {
    await page.goto('/sign-in');
    await visible(page, 'button', 'Sign in');
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    for (const link of [
      page.getByRole('link', { name: 'Forgot password?', exact: true }),
      page.getByRole('link', { name: 'Create an account', exact: true }),
      page.getByRole('link', { name: /^Powered by KNOQRA/ }),
    ]) {
      expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    const found = await targets(page);
    for (const [i, a] of found.entries()) {
      for (const b of found.slice(i + 1)) {
        expect(overlap(a, b), `"${a.name}" overlaps "${b.name}"`).toBe(false);
      }
    }
  });
});

test.describe('on a desktop with a mouse', () => {
  test.use({ viewport: DESKTOP });

  test('the small links look as they did: no extra padding', async ({ page }) => {
    await page.goto('/sign-in');
    for (const link of [
      page.getByRole('link', { name: 'Forgot password?' }),
      page.getByRole('link', { name: 'Create an account' }),
      page.getByRole('link', { name: /^Powered by KNOQRA/ }),
    ]) {
      await expect(link).toHaveCSS('padding-top', '0px');
      await expect(link).toHaveCSS('margin-bottom', '0px');
    }
  });
});
