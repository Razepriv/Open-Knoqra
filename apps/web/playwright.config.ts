import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { API_ORIGIN, API_PORT, WEB_ORIGIN, WEB_PORT } from './e2e/ports';
import { PROMPT_ANSWERED_STORAGE } from './e2e/storage';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
// Never adopt a server that is already running: a stale API or Vite would test the wrong code.
// If a port is taken, Playwright fails with "already used". On Windows `wrangler dev` can leave an
// orphaned workerd.exe on 8787 after its parent dies: find it with `netstat -ano | findstr :8787`
// and stop it with `taskkill /PID <pid> /F`.

// Visual baselines are per platform (font rasterisation differs). The `visual` project runs where
// a baseline folder exists for this platform, or when KNOQRA_VISUAL=1 (to generate one). Elsewhere
// it is left out, with a note, so CI on a platform without baselines still passes.
const baselineDir = fileURLToPath(
  new URL(`./e2e/visual/__baselines__/${process.platform}/`, import.meta.url),
);
const includeVisual = existsSync(baselineDir) || process.env.KNOQRA_VISUAL === '1';
if (!includeVisual) {
  const note = `Visual project skipped: no baselines for ${process.platform} (set KNOQRA_VISUAL=1 to generate them).`;
  process.stdout.write(`${note}\n`);
}
// The pixel capture is a tool, not a test: it runs only when asked for.
const includePixel = process.env.KNOQRA_PIXEL === '1';
// The dead-control crawl and the axe scan visit every route in several frames and take most of an
// hour on a CI runner. CI's per-push run leaves them out; the `E2E (full)` workflow runs them with
// KNOQRA_FULL_E2E=1. Locally they always run.
const slowSuites = ['**/crawl.spec.ts', '**/a11y.spec.ts'];
const skipSlowSuites = !!process.env.CI && process.env.KNOQRA_FULL_E2E !== '1';

// KNOQRA_E2E_BUILD=1 serves the production build (dist/) with `vite preview`, which proxies /api
// like the dev server does. CI sets it after building the Desk: it tests what ships, and a page
// load is a few bundled files where the dev server sends about 200 modules (4 MB of unminified
// JS) per navigation, which on a two-core runner put most of a test's 30 s into page loads.
const serveBuild = process.env.KNOQRA_E2E_BUILD === '1';
if (serveBuild && !existsSync(fileURLToPath(new URL('./dist/index.html', import.meta.url)))) {
  throw new Error(
    'KNOQRA_E2E_BUILD=1 serves dist/, which is missing: run `pnpm --filter @knoqra/web build` first.',
  );
}

// One local `wrangler dev` and one Postgres serve every worker. At the default (half the CPU
// threads) the API answered slower than the 5 s expect timeout and sign-ups timed out, so a
// workstation runs 4. A CI runner has fewer cores than that (two on a private repository's
// standard runner): there 4 workers, each with its own Chromium, starved the API, Vite and each
// other, and steps ran four to six times slower than on a workstation, so CI runs one worker per
// core, up to 4.
const workers = process.env.CI ? Math.min(4, Math.max(1, availableParallelism())) : 4;

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts', // *.test.ts here are vitest unit tests
  globalSetup: './e2e/global-setup.ts',
  forbidOnly: !!process.env.CI,
  workers,
  retries: process.env.CI ? 1 : 0,
  // A shared CI runner, or a dev machine busy with other work, answers slower than an idle one:
  // 5 s expects timed out under load in both, so both wait up to 10 s.
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: WEB_ORIGIN,
    trace: 'retain-on-failure',
    // The call-notification prompt card is answered already (see e2e/storage.ts).
    storageState: PROMPT_ANSWERED_STORAGE,
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: [
        '**/visual*.spec.ts',
        '**/pixel-capture.spec.ts',
        ...(skipSlowSuites ? slowSuites : []),
      ],
      use: {
        ...devices['Desktop Chrome'],
        // Calls ask for the microphone: grant it and feed a fake device, so no prompt blocks a test.
        permissions: ['microphone'],
        launchOptions: {
          args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
        },
      },
    },
    ...(includeVisual
      ? [
          {
            name: 'visual',
            testMatch: '**/visual*.spec.ts',
            use: {
              ...devices['Desktop Chrome'],
              timezoneId: 'UTC',
              locale: 'en-US',
              reducedMotion: 'reduce' as const,
            },
            snapshotPathTemplate: '{testDir}/visual/__baselines__/{platform}/{arg}{ext}',
            expect: {
              toHaveScreenshot: {
                animations: 'disabled' as const,
                caret: 'hide' as const,
                scale: 'css' as const,
                stylePath: fileURLToPath(new URL('./e2e/visual/screenshot.css', import.meta.url)),
                maxDiffPixelRatio: 0.002,
              },
            },
          },
        ]
      : []),
    ...(includePixel
      ? [
          {
            name: 'pixel',
            testMatch: '**/pixel-capture.spec.ts',
            use: { ...devices['Desktop Chrome'] },
          },
        ]
      : []),
  ],
  webServer: [
    {
      command: `pnpm --filter @knoqra/api exec wrangler dev --port ${API_PORT}`,
      cwd: repoRoot,
      url: `${API_ORIGIN}/api/health`,
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `pnpm exec vite${serveBuild ? ' preview' : ''} --port ${WEB_PORT} --strictPort`,
      url: WEB_ORIGIN,
      reuseExistingServer: false,
      // Vite starts while `wrangler dev` does. On a machine busy with other work it took 30 s on
      // its own (config load, then the dependency hash), and twice missed a 60 s budget.
      timeout: 120_000,
    },
  ],
});
