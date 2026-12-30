import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { get, signUp, uniqueEmail } from './helpers';

const app = createApp();

/** The full app, run as a self-hosted instance. */
async function selfhost(
  path: string,
  init: RequestInit,
  overrides: Partial<Env> = { KNOQRA_EDITION: 'selfhost' },
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await app.request(path, init, { ...env, ...overrides } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('a self-hosted instance', () => {
  it('opens after sign-up, with no license key', async () => {
    const cookie = await signUp(uniqueEmail('selfhost'));
    for (const path of ['/api/v1/me', '/api/v1/contacts', '/api/v1/wallet', '/api/v1/calls']) {
      expect((await selfhost(path, { headers: { cookie } })).status, path).toBe(200);
    }
  });

  it('is the edition when KNOQRA_EDITION is unset, and opens the same way', async () => {
    const cookie = await signUp(uniqueEmail('selfhost-unset'));
    const unset = { KNOQRA_EDITION: undefined };
    const status = await selfhost('/api/v1/license', { headers: { cookie } }, unset);
    expect(await status.json()).toEqual({ data: { edition: 'selfhost' }, error: null });
    expect((await selfhost('/api/v1/contacts', { headers: { cookie } }, unset)).status).toBe(200);
  });

  it('still needs a session', async () => {
    expect((await selfhost('/api/v1/contacts', {})).status).toBe(401);
    expect((await selfhost('/api/v1/license', {})).status).toBe(401);
  });

  it('takes no key any more', async () => {
    const cookie = await signUp(uniqueEmail('selfhost-put'));
    const response = await selfhost('/api/v1/license', {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'KNOQRA-LICENSE-1.a.b' }),
    });
    expect(response.status).toBe(404);
  });
});

describe('GET /api/v1/license', () => {
  it('names the cloud edition, which tests run as', async () => {
    const cookie = await signUp(uniqueEmail('edition'));
    const response = await get('/api/v1/license', cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { edition: 'cloud' }, error: null });
  });
});
