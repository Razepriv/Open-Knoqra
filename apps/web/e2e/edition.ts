import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import { CALLER_ID_TAKEN, randomCallerId, saveWithFreeCallerId } from './voice-helpers';

/**
 * Whether the Desk under test carries an edition that provides numbers itself
 * (`DeskExtension.providesNumbers`, set by KNOQRA Cloud's Desk code, which the open-source tree does
 * not have). There, the setup wizard's connect and number steps are the Numbers page's panel, and a
 * workspace connects a provider account of its own in Settings instead.
 */
const EXTENSION_ENTRY = fileURLToPath(new URL('../pro/index.tsx', import.meta.url));
export const PROVIDES_NUMBERS =
  existsSync(EXTENSION_ENTRY) &&
  /\bprovidesNumbers:\s*true\b/.test(readFileSync(EXTENSION_ENTRY, 'utf8'));

const FAKE_KEY = 'KEY0123456789ABCDEFtestonly';

/**
 * Opens the form that saves the workspace's own Telnyx connection and returns where it is: the
 * wizard's connect step in the open-source build, or the Telnyx card in Settings > Connectors where
 * the edition provides numbers.
 */
export async function openOwnTelnyxForm(page: Page): Promise<Page | Locator> {
  if (!PROVIDES_NUMBERS) {
    await page.goto('/setup?step=connect');
    return page;
  }
  await page.goto('/settings');
  const card = page
    .getByRole('region', { name: 'Connectors' })
    .getByRole('region', { name: 'Telnyx' });
  await card.getByRole('button', { name: 'Connect Telnyx' }).click();
  return card;
}

const SAVE_TIMEOUT = { timeout: 15_000 };

/**
 * Connects the workspace's own Telnyx account (the fake provider behind it): through the wizard's
 * connect step in the open-source build, or Settings > Connectors where the edition provides
 * numbers. Resolves once the key is saved. Specs free the caller id with DELETE
 * /api/v1/voice/connection after each test, which removes either.
 */
export async function connectOwnTelnyx(page: Page): Promise<void> {
  const card = await openOwnTelnyxForm(page);
  if (!PROVIDES_NUMBERS) {
    await card.getByLabel('API key').fill(FAKE_KEY);
    await card.getByLabel('Credential connection id').fill('conn-test');
    await saveWithFreeCallerId(page, card, card.getByText('••••only'));
    return;
  }
  await card.getByLabel('API key').fill(FAKE_KEY);
  await card.getByLabel('Credential connection id').fill('conn-test');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await card.getByLabel('Caller id').fill(randomCallerId());
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/connectors/telnyx') && r.request().method() === 'PUT',
      SAVE_TIMEOUT,
    );
    await card.getByRole('button', { name: 'Save connection' }).click();
    if ((await response).status() !== 409) {
      await expect(card.getByText('Key ending ••••only')).toBeVisible(SAVE_TIMEOUT);
      return;
    }
    await expect(card.getByText(CALLER_ID_TAKEN)).toBeVisible();
  }
  throw new Error('Every caller id tried was claimed by another workspace.');
}
