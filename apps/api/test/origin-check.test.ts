import { env } from 'cloudflare:workers';
import { FakeProvider } from '@knoqra/providers';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { trustedOriginsFor } from '../src/auth/auth';
import type { Env } from '../src/env';
import type { AppEnv } from '../src/lib/context';
import { isTrustedOrigin, originCheck } from '../src/middleware/origin-check';
import { api, BASE, cookieHeader, get, PASSWORD, signUp, uniqueEmail } from './helpers';

/*
 * The CSRF defence on the session API (middleware/origin-check.ts), through the real Worker. The
 * test Worker's BETTER_AUTH_URL is BASE, so BASE is the Desk's origin here.
 */

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };
type Me = { user: { name: string } };

const FORGED = 'https://evil.example';

function patchName(cookie: string, name: string, headers: Record<string, string> = {}) {
  return api('/api/v1/me', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie, ...headers },
    body: JSON.stringify({ name }),
  });
}

async function nameOf(cookie: string): Promise<string | undefined> {
  return ((await (await get('/api/v1/me', cookie)).json()) as Envelope<Me>).data?.user.name;
}

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(((await response.json()) as Envelope<unknown>).error?.code).toBe('origin_not_allowed');
}

describe('state-changing session requests from a foreign page', () => {
  it('refuses a forged Origin and changes nothing', async () => {
    const cookie = await signUp(uniqueEmail('csrf'), 'Before Name');
    await expectRefused(await patchName(cookie, 'Forged Name', { origin: FORGED }));
    expect(await nameOf(cookie)).toBe('Before Name');
  });

  it('refuses a sibling subdomain on the same site, even marked same-site', async () => {
    const cookie = await signUp(uniqueEmail('csrf-site'), 'Before Name');
    for (const origin of ['https://knoqra.app', 'https://www.knoqra.app', 'null']) {
      await expectRefused(
        await patchName(cookie, 'Forged Name', { origin, 'sec-fetch-site': 'same-site' }),
      );
    }
    expect(await nameOf(cookie)).toBe('Before Name');
  });

  it('refuses a forged account deletion and keeps the account', async () => {
    const cookie = await signUp(uniqueEmail('csrf-del'), 'Keep Me');
    const r = await api('/api/v1/me', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie, origin: FORGED },
      body: JSON.stringify({ password: PASSWORD }),
    });
    await expectRefused(r);
    expect((await get('/api/v1/me', cookie)).status).toBe(200);
  });

  it('refuses a cross-site or same-site browser request that sends no Origin', async () => {
    const cookie = await signUp(uniqueEmail('csrf-sfs'), 'Before Name');
    for (const site of ['cross-site', 'same-site']) {
      await expectRefused(await patchName(cookie, 'Forged Name', { 'sec-fetch-site': site }));
    }
    expect(await nameOf(cookie)).toBe('Before Name');
  });

  it('refuses before the session lookup, so a forged request without a cookie is 403 too', async () => {
    const r = await api('/api/v1/contacts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: FORGED },
      body: JSON.stringify({ displayName: 'X', phone: '+12025550100' }),
    });
    await expectRefused(r);
  });
});

describe('requests that keep working', () => {
  it('accepts the Desk origin', async () => {
    const cookie = await signUp(uniqueEmail('csrf-ok'), 'Before Name');
    const r = await patchName(cookie, 'Desk Name', {
      origin: BASE,
      'sec-fetch-site': 'same-origin',
    });
    expect(r.status).toBe(200);
    expect(await nameOf(cookie)).toBe('Desk Name');
  });

  it('accepts a same-origin browser request that sends no Origin', async () => {
    const cookie = await signUp(uniqueEmail('csrf-so'), 'Before Name');
    const r = await patchName(cookie, 'Same Origin', { 'sec-fetch-site': 'same-origin' });
    expect(r.status).toBe(200);
  });

  it('accepts a client with neither Origin nor Sec-Fetch-Site (the mobile app, scripts)', async () => {
    const cookie = await signUp(uniqueEmail('csrf-app'), 'Before Name');
    const r = await patchName(cookie, 'App Name');
    expect(r.status).toBe(200);
    expect(await nameOf(cookie)).toBe('App Name');
  });

  it('leaves GET alone, whatever the Origin', async () => {
    const cookie = await signUp(uniqueEmail('csrf-get'), 'Reader');
    const r = await api('/api/v1/me', {
      headers: { cookie, origin: FORGED, 'sec-fetch-site': 'cross-site' },
    });
    expect(r.status).toBe(200);
  });

  it('leaves the health check alone', async () => {
    const r = await api('/api/health', {
      headers: { origin: FORGED, 'sec-fetch-site': 'cross-site' },
    });
    expect(r.status).not.toBe(403);
  });

  it('leaves provider webhooks alone: they prove themselves by signature', async () => {
    const fake = new FakeProvider({ webhookSecret: env.FAKE_WEBHOOK_SECRET as string });
    const body = JSON.stringify({
      id: `ev_csrf_${crypto.randomUUID().slice(0, 8)}`,
      type: 'call.exploded',
      occurred_at: '2026-11-11T10:00:02.000Z',
      resource_id: 'call_1',
      payload: {},
    });
    const r = await api('/webhooks/fake', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fake-signature': await fake.signWebhook(body),
        origin: FORGED,
        'sec-fetch-site': 'cross-site',
      },
      body,
    });
    expect(r.status).toBe(200);
  });

  it('signs up and in from the Desk, and the session then works', async () => {
    const email = uniqueEmail('csrf-auth');
    const deskHeaders = {
      'content-type': 'application/json',
      origin: BASE,
      'sec-fetch-site': 'same-origin',
    };
    const up = await api('/api/auth/sign-up/email', {
      method: 'POST',
      headers: deskHeaders,
      body: JSON.stringify({ email, password: PASSWORD, name: 'Signed Up', acceptTerms: true }),
    });
    expect(up.status).toBe(200);
    const signedIn = await api('/api/auth/sign-in/email', {
      method: 'POST',
      headers: deskHeaders,
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(signedIn.status).toBe(200);
    const cookie = cookieHeader(signedIn);
    const r = await patchName(cookie, 'After Sign In', {
      origin: BASE,
      'sec-fetch-site': 'same-origin',
    });
    expect(r.status).toBe(200);
    const out = await api('/api/auth/sign-out', {
      method: 'POST',
      headers: { ...deskHeaders, cookie },
      body: '{}',
    });
    expect(out.status).toBe(200);
  });
});

/*
 * The middleware alone, on a throwaway app: every method and header combination, in each
 * environment, without the database.
 */

const DESK = 'https://app.knoqra.app';
const LOCAL_DESK = 'http://localhost:5173';
const production = { BETTER_AUTH_URL: DESK, APP_ENV: 'production' } as Env;
const development = { BETTER_AUTH_URL: LOCAL_DESK, APP_ENV: 'development' } as Env;

const probe = new Hono<AppEnv>();
probe.use('*', originCheck);
probe.all('*', (c) => c.text('reached'));

function send(method: string, headers: Record<string, string>, bindings: Env = production) {
  return probe.request('/api/v1/anything', { method, headers }, bindings);
}

const UNSAFE = ['POST', 'PUT', 'PATCH', 'DELETE'];

describe('originCheck', () => {
  it.each([
    FORGED,
    'https://knoqra.app',
    'https://www.knoqra.app',
    'https://status.knoqra.app',
    'https://app.knoqra.app.evil.example',
    'http://app.knoqra.app',
    'https://app.knoqra.app:8443',
    'https://app.knoqra.app/',
    'null',
    '',
    'knoqra-evil://',
    'exp://192.168.1.20:8081',
  ])('refuses Origin %j on every state-changing method', async (origin) => {
    for (const method of UNSAFE) {
      await expectRefused(await send(method, { origin }));
    }
  });

  it('refuses a lowercase method name too', async () => {
    await expectRefused(await send('patch', { origin: FORGED }));
  });

  it.each([
    ['production', production],
    ['development', development],
  ] as const)('accepts each trusted origin in %s', async (_name, bindings) => {
    const trusted = trustedOriginsFor(bindings);
    // A sample origin per entry: a web entry is its own origin; wildcards in app schemes become 1.
    const samples = trusted.map((entry) =>
      entry.startsWith('http') ? new URL(entry).origin : entry.replaceAll('*', '1'),
    );
    expect(samples).toContain(bindings.BETTER_AUTH_URL);
    for (const origin of samples) {
      for (const method of UNSAFE) {
        expect((await send(method, { origin }, bindings)).status).toBe(200);
      }
    }
  });

  it('accepts the mobile app scheme with a host and path', async () => {
    expect((await send('POST', { origin: 'knoqra://auth/callback' })).status).toBe(200);
  });

  it('lets a trusted Origin decide even when the browser says same-site', async () => {
    // The Desk calling the API on a sibling subdomain is same-site, not same-origin.
    const r = await send('POST', { origin: DESK, 'sec-fetch-site': 'same-site' });
    expect(r.status).toBe(200);
  });

  it('refuses the Desk origin of another environment', async () => {
    await expectRefused(await send('POST', { origin: LOCAL_DESK }));
    await expectRefused(await send('POST', { origin: DESK }, development));
  });

  it('accepts a request with neither Origin nor Sec-Fetch-Site', async () => {
    for (const method of UNSAFE) {
      expect((await send(method, {})).status).toBe(200);
    }
  });

  it.each(['cross-site', 'same-site', 'Cross-Site', 'something-else'])(
    'refuses Sec-Fetch-Site %s without an Origin',
    async (site) => {
      for (const method of UNSAFE) {
        await expectRefused(await send(method, { 'sec-fetch-site': site }));
      }
    },
  );

  it.each(['same-origin', 'none'])('accepts Sec-Fetch-Site %s without an Origin', async (site) => {
    expect((await send('POST', { 'sec-fetch-site': site })).status).toBe(200);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('leaves %s alone, whatever the headers', async (method) => {
    const r = await send(method, { origin: FORGED, 'sec-fetch-site': 'cross-site' });
    expect(r.status).toBe(200);
  });

  it('fails closed for web origins when the base URL is not a URL', async () => {
    const broken = { BETTER_AUTH_URL: 'not a url', APP_ENV: 'production' } as Env;
    await expectRefused(await send('POST', { origin: DESK }, broken));
    expect((await send('POST', {}, broken)).status).toBe(200);
  });
});

describe('isTrustedOrigin', () => {
  it('matches a web entry by exact origin only', () => {
    expect(isTrustedOrigin(DESK, [`${DESK}/`])).toBe(true);
    expect(isTrustedOrigin(DESK, [`${DESK}/some/path`])).toBe(true);
    expect(isTrustedOrigin('https://APP.knoqra.app', [DESK])).toBe(false);
    expect(isTrustedOrigin(`${DESK}/x`, [DESK])).toBe(false);
  });

  it('matches an app scheme entry by scheme', () => {
    expect(isTrustedOrigin('knoqra://', ['knoqra://'])).toBe(true);
    expect(isTrustedOrigin('KNOQRA://x', ['knoqra://*'])).toBe(true);
    expect(isTrustedOrigin('https://knoqra', ['knoqra://'])).toBe(false);
    expect(isTrustedOrigin('knoqra:', ['knoqra://'])).toBe(false);
  });
});
