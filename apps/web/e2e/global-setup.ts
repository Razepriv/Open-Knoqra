import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { isMasterKey, migrationUrlFor, parseDevVars } from './dev-vars';
import { WEB_ORIGIN } from './ports';

/** The docker-compose owner role (see docker-compose.yml): local development only. */
const LOCAL_ADMIN_URL = 'postgres://knoqra:knoqra@localhost:54329/knoqra';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const devVars = fileURLToPath(new URL('../../api/.dev.vars', import.meta.url));

/** The Desk's main pages, each its own route chunk that Vite compiles on its first visit. */
const WARM_PAGES = [
  '/',
  '/inbox',
  '/calls',
  '/contacts',
  '/contacts/import',
  '/tasks',
  '/usage',
  '/numbers',
  '/settings',
  '/setup',
];

/**
 * Opens the sign-in page, then each main Desk page with a throwaway account, once, before any
 * test runs. Vite compiles the Desk's modules on their first load, which on a loaded machine
 * outlasted the first tests' budgets (their sign-up timed out, or the first page stayed on its
 * outline); after this every worker starts from a compiled Desk. On the production build CI
 * serves (KNOQRA_E2E_BUILD=1) there is nothing to compile, and the same pass still warms the API's
 * first sign-up and page reads. The web servers are up by now: Playwright starts them before the
 * global setup.
 */
async function warmUpDesk(): Promise<void> {
  const browser = await chromium.launch();
  const wait = { timeout: 180_000 };
  try {
    const page = await browser.newPage();
    await page.goto(`${WEB_ORIGIN}/sign-up`, wait);
    await page.getByLabel('Name').fill('Warm Up');
    await page
      .getByRole('textbox', { name: 'Email', exact: true })
      .fill(`warm-up+${Date.now()}@example.test`);
    await page.getByLabel('Password').fill('correct-horse-battery');
    await page.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByRole('navigation', { name: 'Primary' }).waitFor(wait);
    for (const path of WARM_PAGES) {
      await page.goto(`${WEB_ORIGIN}${path}`, wait);
      await page.locator('h1').first().waitFor(wait);
    }
    await page.goto(`${WEB_ORIGIN}/sign-in`, wait);
  } finally {
    await browser.close();
  }
}

/** Runs once before the suite: the API needs its local secrets and a migrated database. */
export default async function globalSetup(): Promise<void> {
  if (!existsSync(devVars)) {
    throw new Error(
      'apps/api/.dev.vars is missing, so `wrangler dev` has no auth secret. ' +
        'Copy apps/api/.dev.vars.example to apps/api/.dev.vars, set BETTER_AUTH_SECRET, and run the E2E again.',
    );
  }
  const vars = parseDevVars(readFileSync(devVars, 'utf8'));
  if (vars.BETTER_AUTH_URL !== WEB_ORIGIN) {
    throw new Error(
      `apps/api/.dev.vars must set BETTER_AUTH_URL=${WEB_ORIGIN} (the Vite origin that proxies /api).`,
    );
  }
  for (const key of ['BETTER_AUTH_SECRET', 'DATABASE_URL', 'FAKE_WEBHOOK_SECRET']) {
    if (!vars[key]) throw new Error(`apps/api/.dev.vars: ${key} is missing or empty.`);
  }
  // Without it every Telnyx connection save answers 503, and the voice, setup and numbers specs
  // time out waiting for a saved key instead of saying why.
  if (!isMasterKey(vars.CREDENTIALS_MASTER_KEY)) {
    throw new Error(
      'apps/api/.dev.vars: CREDENTIALS_MASTER_KEY must be base64 of 32 random bytes. ' +
        'Generate one with `openssl rand -base64 32`.',
    );
  }
  // Migrate the database this API will use, not the migrate script's default (`knoqra`): with
  // parallel worktrees, each on its own database, the default would land one branch's schema in
  // another's database. An explicit MIGRATION_DATABASE_URL still wins.
  const migrationUrl =
    process.env.MIGRATION_DATABASE_URL ??
    // Checked non-empty above.
    migrationUrlFor(vars.DATABASE_URL ?? '', LOCAL_ADMIN_URL);
  // One command string: Windows needs a shell to find pnpm.cmd.
  const result = spawnSync('pnpm --filter @knoqra/db migrate', {
    cwd: repoRoot,
    shell: true,
    stdio: 'inherit',
    env: { ...process.env, MIGRATION_DATABASE_URL: migrationUrl },
  });
  if (result.status !== 0) {
    throw new Error(
      'Database migration failed. Is Postgres running? Start it with `docker compose up -d`.',
    );
  }
  await warmUpDesk();
}
