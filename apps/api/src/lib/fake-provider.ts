import type { Env } from '../env';
import { editionOf } from '../license/edition';

/**
 * Whether this deployment runs the fake provider: its webhook route, its sender, the dev driver
 * routes and the development starter credit. Never in production, and only while
 * FAKE_WEBHOOK_SECRET is set. KNOQRA Cloud is live on the Wrangler `staging` environment, so on
 * Cloud it runs only in local development and tests: there, credit comes only from payments.
 */
export function fakeProviderEnabled(
  env: Pick<Env, 'APP_ENV' | 'FAKE_WEBHOOK_SECRET' | 'KNOQRA_EDITION'>,
): boolean {
  if (env.APP_ENV === 'production' || !env.FAKE_WEBHOOK_SECRET) return false;
  if (editionOf(env) !== 'cloud') return true;
  return env.APP_ENV === 'development' || env.APP_ENV === 'test';
}
