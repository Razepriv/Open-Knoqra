import { expect, type Page } from '@playwright/test';
import { TWO_FACTOR_PENDING_KEY, TWO_FACTOR_PENDING_MS } from '../src/lib/two-factor';

export const TEST_PASSWORD = 'correct-horse-battery';

/**
 * How long the first signed-in page may take after "Create account". Sign-up hashes a password
 * and migrates a session, then Home loads its day, on a shared dev machine: allow for load.
 */
export const SIGNED_UP = { timeout: 20_000 };

let counter = 0;

/** A unique address per call, so parallel specs never share an account. */
export function uniqueEmail(prefix = 'e2e'): string {
  counter += 1;
  return `${prefix}+${Date.now()}-${counter}-${Math.floor(Math.random() * 1e6)}@example.test`;
}

/** Creates an account through the UI and waits for the signed-in desk. */
export async function signUp(
  page: Page,
  { name = 'Ana Silva', email = uniqueEmail() }: { name?: string; email?: string } = {},
): Promise<{ name: string; email: string }> {
  await page.goto('/sign-up');
  await page.getByLabel('Name').fill(name);
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await page.getByLabel('Password').fill(TEST_PASSWORD);
  await page.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible(SIGNED_UP);
  return { name, email };
}

export async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/sign-in');
  await page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await page.getByLabel('Password').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
}

/**
 * Lets /two-factor show its code step with no real sign-in behind it, for specs that look at the
 * page itself (its outline, its controls): the note a password sign-in leaves in this browser
 * (lib/two-factor.ts). A code sent from there answers that the sign-in timed out.
 */
export async function noteSignInWaitingForCode(page: Page): Promise<void> {
  await page.addInitScript(([key, ms]) => localStorage.setItem(key, String(Date.now() + ms)), [
    TWO_FACTOR_PENDING_KEY,
    TWO_FACTOR_PENDING_MS,
  ] as const);
}
