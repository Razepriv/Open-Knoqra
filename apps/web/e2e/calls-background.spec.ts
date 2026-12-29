import { expect, test } from '@playwright/test';
import { createContact, fakeInbound, incomingDialog, PIPELINE } from './call-helpers';
import { signUp } from './session';

// A call ringing while the Desk tab is in the background: the page cannot really be put behind
// another tab in a test, so the browser's own signals are scripted (document.hidden and the
// Notification API), and the ring still comes through the real webhook, queue and realtime path.
test.describe.configure({ timeout: 90_000 });

interface Recorded {
  title: string;
  closed: boolean;
}

declare global {
  interface Window {
    __notes: Recorded[];
    __clickNote: (index: number) => void;
    __permissionAsked: number;
  }
}

/** Scripts a granted (or still undecided) Notification API and a hidden tab, before the Desk loads. */
async function scriptBrowser(
  page: import('@playwright/test').Page,
  { permission, hidden }: { permission: 'default' | 'granted'; hidden: boolean },
) {
  await page.addInitScript(
    ({ permission, hidden }) => {
      window.__notes = [];
      window.__permissionAsked = 0;
      // This spec is the one that looks at the card: forget that it was answered.
      if (permission === 'default') localStorage.removeItem('knoqra.callNotificationsPrompt');
      const handlers: (() => void)[] = [];
      let current: NotificationPermission = permission;
      class FakeNotification {
        static get permission() {
          return current;
        }
        static async requestPermission() {
          window.__permissionAsked += 1;
          current = 'granted';
          return current;
        }
        onclick: (() => void) | null = null;
        private readonly record: Recorded;
        constructor(title: string) {
          this.record = { title, closed: false };
          window.__notes.push(this.record);
          handlers.push(() => this.onclick?.());
        }
        close() {
          this.record.closed = true;
        }
      }
      Object.defineProperty(window, 'Notification', {
        value: FakeNotification,
        configurable: true,
      });
      window.__clickNote = (index) => handlers[index]?.();
      if (hidden) {
        Object.defineProperty(document, 'hidden', { get: () => true, configurable: true });
      }
    },
    { permission, hidden },
  );
}

test('a call ringing in a background tab shows a system notification that opens the dialog', async ({
  page,
}) => {
  await scriptBrowser(page, { permission: 'granted', hidden: true });
  await signUp(page);
  await createContact(page, 'Priya Natarajan', '+1 202 555 0171');
  await page.goto('/calls');
  await fakeInbound(page, '+12025550171', 'ring');
  await expect(incomingDialog(page)).toBeVisible(PIPELINE);
  await expect
    .poll(() => page.evaluate(() => window.__notes.map((note) => note.title)))
    .toEqual(['Incoming call from Priya Natarajan']);
  // The tab title flashes while it rings.
  await expect.poll(() => page.title(), PIPELINE).toBe('Incoming call');
  // Declining ends the ringing: the notification is closed.
  await incomingDialog(page).getByRole('button', { name: 'Decline' }).click();
  await expect(incomingDialog(page)).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.__notes.every((note) => note.closed)))
    .toBe(true);
});

/**
 * The dev fake provider has no browser phone line, so the voice status is stubbed: `telnyx` is a
 * workspace where calls can ring in this browser (the token then fails, which shows the banner but
 * not the card's absence), `none` is a text-only workspace.
 */
async function stubVoiceStatus(page: import('@playwright/test').Page, provider: 'telnyx' | 'none') {
  await page.route('**/api/v1/voice/status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'cache-control': 'no-store' },
      body: JSON.stringify({
        data: { provider, connected: provider !== 'none', last4: null },
        error: null,
      }),
    }),
  );
  await page.route('**/api/v1/voice/token', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ data: null, error: { code: 'unavailable', message: 'Try later.' } }),
    }),
  );
}

test('the notification prompt card asks only when Allow is clicked', async ({ page }) => {
  await scriptBrowser(page, { permission: 'default', hidden: false });
  await stubVoiceStatus(page, 'telnyx');
  await signUp(page);
  const card = page.getByRole('region', { name: 'Call notifications' });
  await expect(card).toBeVisible();
  // A line that cannot come up says so, never silently.
  await expect(page.getByRole('alert').filter({ hasText: 'Your line is offline' })).toBeVisible();
  expect(await page.evaluate(() => window.__permissionAsked)).toBe(0);
  await card.getByRole('button', { name: 'Allow' }).click();
  await expect(card).toHaveCount(0);
  expect(await page.evaluate(() => window.__permissionAsked)).toBe(1);
});

test('a workspace with no phone line is not asked to allow call notifications', async ({
  page,
}) => {
  await scriptBrowser(page, { permission: 'default', hidden: false });
  await stubVoiceStatus(page, 'none');
  await signUp(page);
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Call notifications' })).toHaveCount(0);
});
