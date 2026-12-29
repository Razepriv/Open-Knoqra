import { expect, type Page, test } from '@playwright/test';
import { PROVIDES_NUMBERS } from './edition';
import { signUp } from './session';

/*
 * The Desk pages a phone user reaches from the app's "Email me a link": billing, the ID check and
 * numbers, on small screens. Cloud only (the setup bar and these pages are KNOQRA Cloud's), so the
 * spec is skipped in the open-source tree. The gate and billing are stubbed where a state is needed.
 */
test.skip(!PROVIDES_NUMBERS, 'These pages belong to KNOQRA Cloud.');

const PHONES = [
  { name: 'iPhone SE, Display Zoom', width: 320, height: 568 },
  { name: 'Small Android', width: 360, height: 740 },
  { name: 'iPhone SE', width: 375, height: 667 },
] as const;

type GateState =
  | 'not_paid'
  | 'verification_needed'
  | 'verification_pending'
  | 'verification_rejected'
  | 'ready'
  | 'limit_reached';

const json = (data: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify({ data, error: null }),
});

/** Answers the purchase gate as one state, for an account that really is signed in. */
async function stubGate(page: Page, state: GateState, verification = 'none'): Promise<void> {
  await page.route('**/api/v1/managed-numbers', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill(
          json({
            gate: {
              state,
              plan: 'payg',
              availableMicros: state === 'not_paid' ? 0 : 5_000_000,
              verification,
              numbers: 0,
              limits: { numbers: 1, concurrentCalls: 1, dailyCalls: 100, dailyMessages: 100 },
              nextPriceMicros: 3_000_000,
            },
            notice: { version: 'v1', title: 'Emergency calling', text: 'No 911.' },
            numbers: [],
          }),
        )
      : route.continue(),
  );
}

/** Payments set up, with one plan per tier, so Billing shows its buttons. */
async function stubBilling(page: Page): Promise<void> {
  await page.route('**/api/v1/billing', (route) =>
    route.fulfill(
      json({
        configured: true,
        keyId: 'rzp_test_local',
        topUp: {
          currency: 'USD',
          minMicros: 5_000_000,
          maxMicros: 500_000_000,
          presetsMicros: [10_000_000, 25_000_000],
          charges: [{ currency: 'USD', minorPerUsd: 100 }],
        },
        plans: (['starter', 'pro', 'max'] as const).flatMap((tier, i) => [
          { tier, period: 'monthly', currency: 'USD', amountMinor: 1500 + i * 2400 },
          { tier, period: 'yearly', currency: 'USD', amountMinor: 14400 + i * 24000 },
        ]),
        subscription: null,
        manualCredit: false,
      }),
    ),
  );
}

type StubVerification = Record<string, unknown> | null;

/** The ID check's status: no check started (the choice of person or business), or one given. */
async function stubVerification(page: Page, verification: StubVerification = null): Promise<void> {
  await page.route('**/api/v1/verification', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill(
          json({
            workspace: 'none',
            verification,
            options: {
              uploads: true,
              maxUploadBytes: 10_000_000,
              phoneChannels: ['call'],
              providerLiveness: false,
              noticeVersion: 'v1',
              retention: { faceDays: 30, documentDays: 90, draftDays: 30, recordDays: 365 },
            },
            canManage: true,
            platformAdmin: false,
          }),
        )
      : route.continue(),
  );
}

/**
 * The page is no wider than the phone. A mobile browser that meets a wider page widens its layout
 * viewport to fit it, so `innerWidth` follows the overflow: compare with the phone's own width.
 */
async function noSidewaysScroll(page: Page, width: number, where: string): Promise<void> {
  const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scroll, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(width);
}

test.describe('the bottom bar on small phones', () => {
  for (const phone of PHONES) {
    test(`${phone.name} (${phone.width} px): nothing scrolls sideways and every icon is in reach`, async ({
      browser,
    }) => {
      const context = await browser.newContext({
        viewport: { width: phone.width, height: phone.height },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      await signUp(page);
      await stubGate(page, 'not_paid');
      for (const path of ['/', '/settings', '/numbers']) {
        await page.goto(path);
        await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
        await expect(page.getByRole('main')).toBeVisible();
        await noSidewaysScroll(page, phone.width, path);
        // The bar's seven: the core pages, then Settings, or More where the edition has pages.
        const nav = page.getByRole('navigation', { name: 'Primary' });
        const links = await nav
          .getByRole('link')
          .or(nav.getByRole('button', { name: 'More' }))
          .evaluateAll((els) =>
            els.map((el) => {
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, width: r.width, height: r.height };
            }),
          );
        expect(links).toHaveLength(7);
        for (const link of links) {
          expect(link.left, `${path}: a rail link starts off screen`).toBeGreaterThanOrEqual(0);
          expect(link.right, `${path}: a rail link ends off screen`).toBeLessThanOrEqual(
            phone.width,
          );
          if (phone.width >= 360) expect(link.width).toBeGreaterThanOrEqual(43.5);
          // Never smaller than a reachable tap target (about 38 px at 320).
          expect(link.width).toBeGreaterThanOrEqual(37);
          expect(Math.abs(link.width - link.height)).toBeLessThanOrEqual(1);
        }
      }
      await context.close();
    });
  }

  test('the verification page fits too', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 320, height: 568 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await signUp(page);
    await stubVerification(page);
    await page.goto('/verify');
    await expect(page.getByText('How do you want to verify?')).toBeVisible();
    await noSidewaysScroll(page, 320, '/verify');
    await context.close();
  });
});

test.describe('landing on Billing from the app link', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test('scrolls to Billing even though its code arrives after the page', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 667 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await signUp(page);
    await stubBilling(page);
    await stubGate(page, 'not_paid');
    // Billing's code is its own chunk: hold it back, as a slow phone connection would.
    let held = 0;
    await page.route(/settings-ui/, async (route) => {
      held += 1;
      await sleep(1500);
      await route.continue();
    });
    await page.goto('/settings#billing');
    const heading = page.getByRole('heading', { name: 'Billing', exact: true });
    await expect(heading).toBeVisible({ timeout: 15_000 });
    expect(held, 'the Billing chunk was held back, so the test means something').toBeGreaterThan(0);
    // Scrolled to, not merely in view: the heading sits near the top of the screen.
    await expect
      .poll(async () => (await heading.boundingBox())?.y ?? Number.POSITIVE_INFINITY)
      .toBeLessThan(120);
    await context.close();
  });

  test('does not jump when the person starts reading while Billing loads', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 667 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await signUp(page);
    await stubBilling(page);
    await stubGate(page, 'not_paid');
    let held = 0;
    await page.route(/settings-ui/, async (route) => {
      held += 1;
      await sleep(2500);
      await route.continue();
    });
    // The page listens for the person's first scroll or key press once the account has loaded.
    const account = page.waitForResponse((r) => /\/api\/v1\/me$/.test(r.url()));
    await page.goto('/settings#billing');
    await account;
    await expect(page.getByRole('heading', { name: 'Profile' })).toBeVisible();
    await page.waitForTimeout(400);
    await page.keyboard.press('Shift');
    await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await page.waitForTimeout(1200);
    expect(held, 'the Billing chunk was held back, so the test means something').toBeGreaterThan(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await context.close();
  });
});

test.describe('the sign-in link page on a small phone', () => {
  const TOKEN = 'a'.repeat(43);
  for (const phone of [
    { width: 375, height: 667 },
    { width: 320, height: 568 },
  ]) {
    test(`shows Continue on the first screen at ${phone.width} px`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: phone,
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      // The page only exchanges the token on a tap, so any well-formed one will do.
      await page.goto(`/web-link#token=${TOKEN}`);
      const button = page.getByRole('button', { name: 'Continue' });
      await expect(button).toBeVisible();
      const box = await button.boundingBox();
      expect(box, 'Continue has a box').not.toBeNull();
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(phone.height);
      // The brand and the attribution stay.
      await expect(page.getByRole('link', { name: /^Powered by KNOQRA/ })).toBeVisible();
      await noSidewaysScroll(page, phone.width, '/web-link');
      await context.close();
    });
  }
});

test.describe('touch targets at 375 px', () => {
  /** The height of each visible control in the region, in CSS pixels. */
  async function heights(page: Page, scope: string): Promise<number[]> {
    return page.locator(`${scope} :is(a, button)`).evaluateAll((els) =>
      els
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
        .map((r) => r.height),
    );
  }

  test('the setup bar buttons are 44 px tall', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 667 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await signUp(page);
    await stubGate(page, 'verification_needed');
    await page.goto('/');
    await expect(page.getByText('Finish setting up to get your business number')).toBeVisible();
    const found = await heights(page, '[role=status]:has-text("Finish setting up")');
    expect(found.length).toBeGreaterThan(0);
    for (const height of found) expect(height).toBeGreaterThanOrEqual(43.5);
    await context.close();
  });

  test('the ID check buttons and its fields are 44 px tall', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 375, height: 667 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    await signUp(page);
    await stubVerification(page, {
      id: 'idv_1',
      subject: 'person',
      status: 'draft',
      // Details given, so the photo steps and "Edit details" show their pill buttons.
      details: {
        legalName: 'Asha Rao',
        address: {
          line1: '1 Main St',
          city: 'Chennai',
          region: 'TN',
          postalCode: '600001',
          country: 'IN',
        },
        idType: 'pan',
        idLast4: '1234',
      },
      phone: null,
      phoneVerified: false,
      documents: [],
      checks: [],
      gaps: ['id_front', 'selfie'],
      submittedAt: null,
      decidedAt: null,
      decisionReason: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    await page.goto('/verify');
    // The page draws its outline first: wait for the real content before measuring.
    await expect(page.getByRole('button', { name: 'Edit details' })).toBeVisible();
    const pills = await page
      .locator('#main [class*="max-sm:h-11"]')
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    expect(pills.length, 'the pill buttons were found').toBeGreaterThan(0);
    for (const height of pills) expect(height).toBeGreaterThanOrEqual(43.5);
    const fonts = await page
      .locator(
        '#main :is(input, select, textarea):not([type=file], [type=checkbox], [type=radio], [type=hidden])',
      )
      .evaluateAll((els) => els.map((el) => Number.parseFloat(getComputedStyle(el).fontSize)));
    expect(fonts.length, 'the form fields were found').toBeGreaterThan(0);
    for (const size of fonts)
      expect(size, 'a field smaller than 16 px zooms on iOS').toBeGreaterThanOrEqual(16);
    await context.close();
  });
});
