import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import { CALLER_ID_TAKEN, randomCallerId, saveWithFreeCallerId } from './voice-helpers';

/**
 * Whether the Desk under test carries an edition that provides numbers itself
 * (`DeskExtension.providesNumbers`, set by KNOQRA Cloud's Desk code, which the open-source tree does
 * not have). There, the setup wizard's connect and number steps are the Numbers page's panel, and a
 * workspace without a provider account of its own is never offered one: the Desk points it to
 * getting a number. A workspace whose own account is saved keeps its card in Settings > Connectors.
 */
const EXTENSION_ENTRY = fileURLToPath(new URL('../pro/index.tsx', import.meta.url));
export const PROVIDES_NUMBERS =
  existsSync(EXTENSION_ENTRY) &&
  /\bprovidesNumbers:\s*true\b/.test(readFileSync(EXTENSION_ENTRY, 'utf8'));

/**
 * Whether the edition adds pages of its own to the rail (`DeskExtension.navItems`: KNOQRA Cloud's
 * Companies and Deals). Below 1024px they and Settings sit behind the bar's More button.
 */
export const HAS_EDITION_PAGES =
  existsSync(EXTENSION_ENTRY) && /\bnavItems:\s*\[/.test(readFileSync(EXTENSION_ENTRY, 'utf8'));

const FAKE_KEY = 'KEY0123456789ABCDEFtestonly';

const SAVE_TIMEOUT = { timeout: 15_000 };

/** The Telnyx card in Settings > Connectors. */
export function telnyxCard(page: Page): Locator {
  return page.getByRole('region', { name: 'Connectors' }).getByRole('region', { name: 'Telnyx' });
}

/**
 * Connects the workspace's own Telnyx account (the fake provider behind it). In the open-source
 * build, through the wizard's connect step. Where the edition provides numbers, the Desk never
 * offers a connector form to a workspace without a provider account of its own (it points to
 * getting a number instead), so the connection is saved through the API, as an existing own
 * account would be, and the Telnyx card in Settings > Connectors then shows it. Resolves once the
 * key is saved and shown, on the connect step or on Settings. Specs free the caller id with DELETE
 * /api/v1/voice/connection after each test, which removes either.
 */
export async function connectOwnTelnyx(page: Page): Promise<void> {
  if (!PROVIDES_NUMBERS) {
    await page.goto('/setup?step=connect');
    await page.getByLabel('API key').fill(FAKE_KEY);
    await page.getByLabel('Credential connection id').fill('conn-test');
    await saveWithFreeCallerId(page, page, page.getByText('••••only'));
    return;
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await page.request.put('/api/v1/connectors/telnyx', {
      data: { apiKey: FAKE_KEY, connectionId: 'conn-test', callerIdE164: randomCallerId() },
    });
    if (response.status() === 409) continue;
    expect(response.ok(), `Saving the Telnyx connection answered ${response.status()}`).toBe(true);
    await page.goto('/settings');
    await expect(telnyxCard(page).getByText('Key ending ••••only')).toBeVisible(SAVE_TIMEOUT);
    return;
  }
  throw new Error(`${CALLER_ID_TAKEN} Every caller id tried was claimed by another workspace.`);
}
