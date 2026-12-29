import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import {
  callButton,
  callState,
  createContact,
  dialer,
  grantManualCall,
  liveCall,
  outcomeDialog,
  PIPELINE,
} from './call-helpers';
import {
  ARRIVES,
  bubble,
  conversationPane,
  grantConsent,
  inbound,
  messageBox,
  openInbox,
  phonePool,
  setSandbox,
} from './inbox-helpers';
import { WEB_ORIGIN } from './ports';
import { signUp } from './session';

// The Desk under its real security headers. The rest of the suite runs on Vite's dev server (which
// injects inline scripts of its own) or, in CI, on `vite preview`, and neither sends the Desk's
// headers. So this spec serves the production build (dist/) itself, adds the `/*` headers of the
// finished dist/_headers to each document, and lets /api through to the API as usual. Any script,
// style, image, font, worker or request the policy blocks shows up as a securitypolicyviolation
// event, and so does a form post an edition's report-only line reports.
//
// Needs `pnpm --filter @knoqra/web build` first. Locally it skips without one. CI's E2E jobs build
// the Desk before the suite, so there a missing or unfinished build fails these tests instead.

const dist = new URL('../dist/', import.meta.url);
const headersFile = new URL('_headers', dist);
const built =
  existsSync(headersFile) && !readFileSync(headersFile, 'utf8').includes('INLINE_SCRIPT_HASHES');

/** The headers of one path rule in dist/_headers, e.g. "/*". */
function headersFor(rule: string): Record<string, string> {
  const lines = readFileSync(headersFile, 'utf8').split('\n');
  const start = lines.indexOf(rule);
  if (start === -1) throw new Error(`dist/_headers has no ${rule} rule`);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (!/^\s+\S/.test(line)) break;
    const colon = line.indexOf(':');
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return headers;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
};

/** Serves dist/ with the Desk's headers (SPA fallback to index.html) and records violations. */
async function underPolicy(page: Page): Promise<string[]> {
  const desk = headersFor('/*');
  // Chrome's local network access check treats a document this spec fulfils as public, and refuses
  // its realtime socket to localhost (net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS). A deploy
  // serves the page and the socket from one origin, so allow it here.
  await page.context().grantPermissions(['local-network-access'], { origin: WEB_ORIGIN });
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __csp: string[] }).__csp = seen;
    document.addEventListener('securitypolicyviolation', (event) => {
      seen.push(`${event.effectiveDirective} blocked ${event.blockedURI || 'inline'}`);
    });
  });
  await page.route(`${WEB_ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith('/api/')) return route.fallback();
    const asset = new URL(`.${decodeURIComponent(pathname)}`, dist);
    const isFile = pathname !== '/' && existsSync(asset) && statSync(asset).isFile();
    const file = isFile ? asset : new URL('index.html', dist);
    await route.fulfill({
      status: 200,
      body: readFileSync(file),
      headers: {
        ...desk,
        'content-type': TYPES[extname(file.pathname)] ?? 'application/octet-stream',
      },
    });
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (/Content.Security.Policy/i.test(message.text())) errors.push(message.text());
  });
  return errors;
}

async function violations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __csp: string[] }).__csp);
}

test.describe('Desk security headers', () => {
  test.skip(!built && !process.env.CI, 'needs a production build: pnpm --filter @knoqra/web build');
  test.beforeEach(() => {
    if (!built) {
      throw new Error(
        'dist/_headers is missing or unfinished: CI must run `pnpm --filter @knoqra/web build` before the E2E.',
      );
    }
  });

  test('the finished policy is enforced, with the hashes and the protections', () => {
    const desk = headersFor('/*');
    const full = desk['content-security-policy'] ?? '';
    // One hash for each of index.html's inline scripts: saved theme, stale build, outline picker.
    expect(full).toMatch(/^default-src 'self'; script-src 'self' ('sha256-[A-Za-z0-9+/=]+' ){3}/);
    expect(full).not.toMatch(/script-src[^;]*'unsafe-/);
    for (const directive of ["frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'"]) {
      expect(full).toContain(directive);
    }
    // At most form-action stays report-only, where an edition keeps it so.
    expect([undefined, "form-action 'self'"]).toContain(
      desk['content-security-policy-report-only'],
    );
    expect(desk['x-frame-options']).toBe('DENY');
    expect(desk['strict-transport-security']).toBe('max-age=31536000');
  });

  test('the auth pages run their inline scripts with no violation', async ({ page }) => {
    const errors = await underPolicy(page);
    for (const path of ['/sign-in', '/sign-up', '/forgot-password']) {
      await page.goto(path);
      await expect(page.getByRole('button').first()).toBeVisible();
      // The outline picker ran (an inline script): the auth outline was marked before React.
      expect(await violations(page), path).toEqual([]);
    }
    // The saved-theme script ran too.
    await page.evaluate(() => localStorage.setItem('knoqra.theme', 'dark'));
    await page.goto('/sign-in');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await violations(page)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a page from the build before a deploy reloads once, then loads', async ({ page }) => {
    const errors = await underPolicy(page);
    // An edge still on the previous build serves its index.html, which names hashed files this
    // build does not have: they fall back to index.html, which no browser runs as a module.
    const current = readFileSync(new URL('index.html', dist), 'utf8');
    const stale = current.replace(/\/assets\/([^"/]+?)-[\w-]{8}\.js/g, '/assets/$1-0ld0ld00.js');
    expect(stale).not.toBe(current);
    let staleLeft = 1;
    let documents = 0;
    await page.route(`${WEB_ORIGIN}/sign-in`, async (route) => {
      documents += 1;
      if (staleLeft <= 0) return route.fallback();
      staleLeft -= 1;
      await route.fulfill({
        status: 200,
        body: stale,
        headers: { ...headersFor('/*'), 'content-type': 'text/html; charset=utf-8' },
      });
    });
    await page.goto('/sign-in');
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
    expect(documents, 'the stale page, then one reload').toBe(2);
    expect(await violations(page)).toEqual([]);

    // The same stale page again in this tab, and the edge keeps serving it: no reload loop, the
    // page stays on its outline.
    documents = 0;
    staleLeft = Number.POSITIVE_INFINITY;
    await page.goto('/sign-in');
    await page.waitForTimeout(1_500);
    expect(documents, 'no second reload').toBe(1);
    await expect(page.locator('#kq-outline')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('the signed-in Desk loads its pages with no violation', async ({ page }) => {
    // Sign-up plus eight pages, each waiting for the network to settle.
    test.setTimeout(120_000);
    const errors = await underPolicy(page);
    await signUp(page);
    for (const path of [
      '/',
      '/calls',
      '/inbox',
      '/contacts',
      '/tasks',
      '/numbers',
      '/usage',
      '/settings',
    ]) {
      await page.goto(path);
      await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
      await page.waitForLoadState('networkidle');
      expect(await violations(page), path).toEqual([]);
    }
    expect(errors).toEqual([]);
  });

  test('a call and a text run with no violation', async ({ page }) => {
    // The voice client, the realtime socket (wss: on this origin) and the Inbox, on the fake
    // provider, whose webhooks take a queue hop each.
    test.setTimeout(120_000);
    const errors = await underPolicy(page);
    await signUp(page);
    const next = phonePool();
    let phone = next();
    // The fake provider ends a call to 0190, 0191 or 0192 busy, unanswered or failed.
    while (/019[0-2]$/.test(phone)) phone = next();
    const id = await createContact(page, 'Noor Haddad', phone);
    await grantManualCall(page, id);

    await page.goto(`/calls?contactId=${id}`);
    await expect(dialer(page).getByText('Noor Haddad')).toBeVisible();
    await callButton(page).click();
    await expect(callState(page)).toHaveText('Connected', PIPELINE);
    await liveCall(page).getByRole('button', { name: 'Hang up' }).click();
    const dialog = outcomeDialog(page);
    await expect(dialog).toBeVisible(PIPELINE);
    await dialog.getByRole('radio', { name: 'Follow-up' }).check();
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(callState(page)).toHaveText('Call ended', PIPELINE);
    expect(await violations(page), 'call').toEqual([]);

    const senders = await setSandbox(page, 'approved', 'approved');
    await grantConsent(page, id, 'sms');
    await openInbox(page, id, 'sms');
    await expect(messageBox(page)).toBeVisible(ARRIVES);
    await inbound(page, { channel: 'sms', to: senders.sms.address, from: phone, body: 'Hello?' });
    await expect(bubble(page, 'Hello?')).toBeVisible(ARRIVES);
    await messageBox(page).fill('Your quote is ready.');
    await conversationPane(page).getByRole('button', { name: 'Send' }).click();
    await expect(bubble(page, 'Your quote is ready.')).toBeVisible(ARRIVES);
    expect(await violations(page), 'text').toEqual([]);
    expect(errors).toEqual([]);
  });
});
