import { SELF } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { type Handler, Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { UNSUBSCRIBE_PATH, unsubscribeToken } from '../src/email/unsubscribe';
import type { AppEnv } from '../src/lib/context';
import { API_CSP, HSTS, HTML_PAGE_CSP, securityHeaders } from '../src/middleware/security-headers';

/** The live API is reached over HTTPS; HSTS is only meaningful (and only sent) there. */
const HTTPS = 'https://localhost:8787';

function secure(path: string, init?: RequestInit): Promise<Response> {
  return SELF.fetch(`${HTTPS}${path}`, init);
}

/** The headers every API response carries, whatever its body. */
function expectBaseline(r: Response) {
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('x-frame-options')).toBe('DENY');
  expect(r.headers.get('referrer-policy')).toBe('no-referrer');
  expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000');
}

describe('security headers on JSON responses', () => {
  it('locks down a JSON route', async () => {
    const r = await secure('/api/health');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expectBaseline(r);
    expect(r.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
  });

  it('locks down errors: an unauthenticated 401 and an unknown route', async () => {
    for (const path of ['/api/v1/contacts', '/api/v1/no-such-route', '/nothing-here']) {
      const r = await secure(path);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expectBaseline(r);
      expect(r.headers.get('content-security-policy'), path).toBe(API_CSP);
    }
  });

  it("locks down Better Auth's JSON answers", async () => {
    const r = await secure('/api/auth/get-session');
    expectBaseline(r);
    expect(r.headers.get('content-security-policy')).toBe(API_CSP);
  });

  it('keeps Cache-Control and the session cookie working', async () => {
    const r = await secure('/api/health');
    expect(r.headers.get('cache-control')).toBe('no-store');
    const signIn = await secure('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:8787' },
      body: JSON.stringify({ email: 'nobody@example.test', password: 'wrong-password-123' }),
    });
    // A failed sign-in still answers through the same middleware, with the same headers.
    expect(signIn.status).toBe(401);
    expectBaseline(signIn);
  });

  it('sends no HSTS over plain HTTP (local development), and the rest as usual', async () => {
    const r = await SELF.fetch('http://localhost:8787/api/health');
    expect(r.headers.get('strict-transport-security')).toBeNull();
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toBe(API_CSP);
  });
});

describe('security headers on the HTML pages the API serves', () => {
  it('keeps the unsubscribe page policy (inline styles, a form posting to itself)', async () => {
    const token = await unsubscribeToken(env.BETTER_AUTH_SECRET, 'user-headers');
    const r = await secure(`${UNSUBSCRIBE_PATH}?u=user-headers&t=${encodeURIComponent(token)}`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    expectBaseline(r);
    const csp = r.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(await r.text()).toContain('<form method="post"');
  });

  it('keeps the policy on the unsubscribe error page too', async () => {
    const r = await secure(`${UNSUBSCRIBE_PATH}?u=x&t=forged`);
    expect(r.status).toBe(400);
    expectBaseline(r);
    expect(r.headers.get('content-security-policy')).toContain("form-action 'self'");
  });

  it("gives Better Auth's error page a policy that allows its inline styles only", async () => {
    const r = await secure('/api/auth/error?error=state_mismatch');
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    expectBaseline(r);
    expect(r.headers.get('content-security-policy')).toBe(HTML_PAGE_CSP);
    const page = await r.text();
    // The page has inline styles and no script, which is what the policy allows.
    expect(page).toContain('<style>');
    expect(page).not.toMatch(/<script/i);
  });
});

describe('the middleware itself', () => {
  function appWith(handler: Handler<AppEnv>) {
    const app = new Hono<AppEnv>();
    app.use('*', securityHeaders);
    app.get('/x', handler);
    return app;
  }

  it("never replaces a route's own headers", async () => {
    const app = appWith((c) =>
      c.html('<p>hi</p>', 200, {
        'content-security-policy': "default-src 'none'; sandbox",
        'referrer-policy': 'same-origin',
        'x-frame-options': 'SAMEORIGIN',
        'strict-transport-security': 'max-age=60',
      }),
    );
    const r = await app.request(`${HTTPS}/x`);
    expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(r.headers.get('referrer-policy')).toBe('same-origin');
    expect(r.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(r.headers.get('strict-transport-security')).toBe('max-age=60');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('gives an HTML page without a policy the HTML default', async () => {
    const r = await appWith((c) => c.html('<p>hi</p>')).request(`${HTTPS}/x`);
    expect(r.headers.get('content-security-policy')).toBe(HTML_PAGE_CSP);
    expect(r.headers.get('strict-transport-security')).toBe(HSTS);
  });

  it('adds to a response whose headers cannot be changed in place', async () => {
    const r = await appWith(() => Response.redirect('https://example.test/', 302)).request(
      `${HTTPS}/x`,
    );
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('https://example.test/');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
  });

  it('leaves a WebSocket upgrade untouched', async () => {
    const app = appWith(() => {
      const [client, server] = Object.values(new WebSocketPair());
      server?.accept();
      return new Response(null, { status: 101, webSocket: client });
    });
    const r = await app.request(`${HTTPS}/x`, { headers: { upgrade: 'websocket' } });
    expect(r.status).toBe(101);
    expect(r.webSocket).toBeTruthy();
    expect(r.headers.get('content-security-policy')).toBeNull();
    r.webSocket?.accept();
    r.webSocket?.close();
  });
});
