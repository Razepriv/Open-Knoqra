import { FakeProvider, TelnyxWebhookAdapter, type WebhookAdapter } from '@knoqra/providers';
import type { Env } from '../env';
import { fakeProviderEnabled } from './fake-provider';

/**
 * The fake provider exists for development, tests and staging only. In production, or when its
 * secret is not configured, it is simply unavailable (callers answer 404). Telnyx is available
 * whenever the platform webhook public key is configured.
 */
export function adapterFor(provider: string, env: Env): WebhookAdapter | null {
  if (provider === 'telnyx') {
    return env.TELNYX_PUBLIC_KEY
      ? new TelnyxWebhookAdapter({ publicKeyBase64: env.TELNYX_PUBLIC_KEY })
      : null;
  }
  if (provider !== 'fake' || !fakeProviderEnabled(env) || !env.FAKE_WEBHOOK_SECRET) return null;
  return new FakeProvider({ webhookSecret: env.FAKE_WEBHOOK_SECRET });
}
