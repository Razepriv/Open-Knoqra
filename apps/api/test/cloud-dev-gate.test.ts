import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { OpenAPIHono } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { requestAuth } from '../src/lib/auth-context';
import type { AppEnv } from '../src/lib/context';
import { requestDb } from '../src/lib/db';
import { tenant } from '../src/middleware/tenant';
import { devFakeProvider } from '../src/routes/dev-fake-provider';
import { devFakeVoice } from '../src/routes/dev-fake-voice';
import { walletRoutes } from '../src/routes/wallet';
import { signUp, uniqueEmail } from './helpers';

/**
 * KNOQRA Cloud is live on the Wrangler `staging` environment. The fake provider, its development
 * starter credit and the dev driver routes are for local development and tests only there, even
 * when FAKE_WEBHOOK_SECRET is set (the test bindings set it).
 */
const cloudStaging = { ...env, KNOQRA_EDITION: 'cloud', APP_ENV: 'staging' } as Env;

function appWith(routes: OpenAPIHono<AppEnv>): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();
  app.use('/api/v1/*', requestDb, requestAuth, tenant());
  app.route('/', routes);
  return app;
}

async function send(
  app: OpenAPIHono<AppEnv>,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await app.request(
    path,
    body === undefined
      ? { headers: { cookie } }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify(body),
        },
    cloudStaging,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

describe('KNOQRA Cloud on the staging environment', () => {
  it('opens a new wallet with no development starter credit', async () => {
    const cookie = await signUp(uniqueEmail('cloud-staging-wallet'));
    const response = await send(appWith(walletRoutes), '/api/v1/wallet', cookie);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { balanceMicros: number } };
    expect(body.data.balanceMicros).toBe(0);
  });

  it('answers the fake provider dev routes 404', async () => {
    const cookie = await signUp(uniqueEmail('cloud-staging-dev'));
    const usage = await send(appWith(devFakeProvider), '/api/v1/dev/fake-provider/usage', cookie, {
      date: '2026-11-20',
      costMicros: 10_000_000,
    });
    expect(usage.status).toBe(404);
    const inbound = await send(appWith(devFakeVoice), '/api/v1/dev/fake-voice/inbound', cookie, {
      from: '+15555550123',
    });
    expect(inbound.status).toBe(404);
  });
});
