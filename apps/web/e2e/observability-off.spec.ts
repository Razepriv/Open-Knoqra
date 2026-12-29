import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { WEB_ORIGIN } from './ports';
import { type Manifest, SDKS, scriptsOutsideSdks } from './sdk-chunks';
import { signUp } from './session';

/**
 * A request for Sentry or PostHog code or endpoints. Vite dev serves the Desk's own modules by
 * source path, and the always-loaded wrapper (`/src/lib/observability/sentry.ts`) is named after
 * the integration, so own source is allowed, except the lazy `*-sdk.ts` entry points that pull in
 * the SDK packages: those must never load while the integration is off. On the dev server a static
 * import of an SDK is a request of its own too. In the production build (KNOQRA_E2E_BUILD=1) the
 * wrapper is in the main bundle and the SDKs are their own `/assets/*-sdk-<hash>.js` chunks, which
 * this rule catches while they stay lazy. SDK code that a static import folds into another chunk
 * has no URL of its own: the last test reads the build for that.
 */
function isSdkRequest(url: string): boolean {
  if (!/sentry|posthog/i.test(url)) return false;
  const { pathname } = new URL(url);
  return !pathname.startsWith('/src/') || /-sdk\.ts$/.test(pathname);
}

function expectOnlyOwnOrigin(urls: readonly string[]): void {
  // Inline data: and blob: URLs never leave the browser, so they carry no origin to check.
  const network = urls.filter((url) => !/^(data|blob):/.test(url));
  const offOrigin = network.filter((url) => new URL(url).origin !== WEB_ORIGIN);
  expect(offOrigin).toEqual([]);
  expect(network.filter(isSdkRequest)).toEqual([]);
}

/**
 * With no Sentry or PostHog keys (the local and E2E default), the Desk talks to nobody but its
 * own origin: no SDK download, no event, no third-party request of any kind.
 */
test('with observability off, every request stays on the Desk origin', async ({ page }) => {
  const urls: string[] = [];
  page.on('request', (request) => {
    urls.push(request.url());
  });

  await signUp(page);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
  await page.goto('/contacts');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/contacts/);
  await page.goBack();
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();

  expect(urls.length).toBeGreaterThan(0);
  expectOnlyOwnOrigin(urls);

  const before = urls.length;
  await page.goto('/settings');
  await expect(page.getByLabel('Share anonymous usage data')).toHaveAccessibleDescription(
    /switched off on this server/,
  );
  // The final visit is checked too, so no recorded request goes unchecked.
  expect(urls.length).toBeGreaterThan(before);
  expectOnlyOwnOrigin(urls);
});

/**
 * A static import of an SDK from code that loads anyway (main.tsx, a route, a shared module) puts
 * the SDK in that code's chunk, whose URL names no SDK, so the requests above look clean. So no
 * script in the build but the SDKs' own chunks may carry SDK code.
 */
test('with observability off, no script outside the lazy SDK chunks carries SDK code', () => {
  test.skip(
    process.env.KNOQRA_E2E_BUILD !== '1',
    'Reads the production build: build the Desk and set KNOQRA_E2E_BUILD=1, as CI does.',
  );
  const dist = new URL('../dist/', import.meta.url);
  const read = (file: string): string => readFileSync(new URL(file, dist), 'utf8');
  const manifest = JSON.parse(read('.vite/manifest.json')) as Manifest;

  const scripts = scriptsOutsideSdks(
    manifest,
    SDKS.map((sdk) => sdk.entry),
  ).map((key) => manifest[key]?.file ?? key);
  // A real build has over a hundred scripts: a short list would mean the walk missed most of it.
  expect(scripts.length).toBeGreaterThan(10);
  const found = scripts.flatMap((file) => {
    const code = read(file);
    return SDKS.filter((sdk) => code.includes(sdk.marker)).map((sdk) => `${sdk.name} in ${file}`);
  });
  expect(found).toEqual([]);

  // Each marker must still be in its own SDK's chunk, or the clean result above proves nothing.
  for (const sdk of SDKS) {
    const file = manifest[sdk.entry]?.file;
    if (file === undefined) throw new Error(`The build has no chunk of its own for ${sdk.entry}.`);
    expect(read(file).includes(sdk.marker), `${sdk.name}'s chunk carries ${sdk.marker}`).toBe(true);
  }
});
