import { describe, expect, it } from 'vitest';
import { isDeskRedirect } from '../src/auth/auth';
import { sentEmails } from '../src/lib/email';
import { api, authPost, BASE, signUp, uniqueEmail } from './helpers';

/*
 * A password reset link carries a live reset token. Better Auth appends that token to the page it
 * redirects to, so the link may only ever lead to the Desk (BETTER_AUTH_URL), never to the
 * knoqra:// app scheme or any other address the person asking for the reset chose.
 */

function requestReset(email: string, redirectTo?: string, origin = BASE): Promise<Response> {
  return api('/api/auth/request-password-reset', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify(redirectTo === undefined ? { email } : { email, redirectTo }),
  });
}

/** The token of the reset link (in its fragment) in the latest reset email to `email` after `before`. */
function emailedResetToken(email: string, before: number): string {
  const text = sentEmails.slice(before).find((m) => m.to === email)?.text ?? '';
  const token = /\/reset-password#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
  if (!token) throw new Error(`no reset token in the email to ${email}`);
  return token;
}

/**
 * Better Auth's own link, which reset emails carried before they linked to the Desk page with the
 * token in the fragment. Links already sent still reach it until they expire.
 */
function olderEmailLink(token: string, callbackURL: string): string {
  return `/api/auth/reset-password/${token}?callbackURL=${encodeURIComponent(callbackURL)}`;
}

function openLink(path: string): Promise<Response> {
  return api(path, { redirect: 'manual' });
}

describe('password reset redirect', () => {
  it('refuses a reset link to another web origin', async () => {
    const email = uniqueEmail('reset-web');
    await signUp(email, 'Reset Web');
    const before = sentEmails.length;
    const r = await requestReset(email, 'https://evil.example/reset-password');
    expect(r.status).toBe(403);
    expect(sentEmails.slice(before).filter((m) => m.to === email)).toHaveLength(0);
  });

  it.each([
    'knoqra://other-app/cb',
    'knoqra://',
    'knoqra://reset-password',
    'knoqra:///reset-password',
    'knoqra://localhost:8787/reset-password',
  ])('refuses a reset link that leads to the app scheme (%s)', async (redirectTo) => {
    const email = uniqueEmail('reset-scheme');
    await signUp(email, 'Reset Scheme');
    const before = sentEmails.length;
    const r = await requestReset(email, redirectTo);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { code?: string }).code).toBe('INVALID_REDIRECT_URL');
    expect(sentEmails.slice(before).filter((m) => m.to === email)).toHaveLength(0);
  });

  it.each([
    '//evil.example/reset-password',
    '/\\evil.example/reset-password',
    'http://localhost:8787@evil.example/reset-password',
    'javascript:alert(1)',
  ])('refuses a reset link that only looks like the Desk (%s)', async (redirectTo) => {
    const email = uniqueEmail('reset-lookalike');
    await signUp(email, 'Reset Lookalike');
    const before = sentEmails.length;
    const r = await requestReset(email, redirectTo);
    expect([400, 403]).toContain(r.status);
    expect(sentEmails.slice(before).filter((m) => m.to === email)).toHaveLength(0);
  });

  it('a link in the older form never forwards its token to the app scheme', async () => {
    const email = uniqueEmail('reset-callback');
    await signUp(email, 'Reset Callback');
    const before = sentEmails.length;
    expect((await requestReset(email, '/reset-password')).status).toBe(200);
    const token = emailedResetToken(email, before);

    const r = await openLink(olderEmailLink(token, 'knoqra://other-app/cb'));
    const location = r.headers.get('location') ?? '';
    expect(location).not.toMatch(/^knoqra:/);
    expect(location).not.toContain(token);
    expect(r.status).toBe(403);
  });

  it('a link in the older form never forwards its token to another web origin', async () => {
    const email = uniqueEmail('reset-callback-web');
    await signUp(email, 'Reset Callback Web');
    const before = sentEmails.length;
    expect((await requestReset(email, '/reset-password')).status).toBe(200);
    const token = emailedResetToken(email, before);

    for (const target of ['https://evil.example/cb', '//evil.example/cb', '/\\evil.example/cb']) {
      const r = await openLink(olderEmailLink(token, target));
      expect(r.headers.get('location') ?? '').not.toContain(token);
      expect(r.status).toBe(403);
    }
  });

  it.each([
    ['the Desk page as the Desk sends it', `${BASE}/reset-password`],
    ['a relative Desk path', '/reset-password'],
  ])('a link emailed in the older form still sends the token to %s', async (_label, redirectTo) => {
    const email = uniqueEmail('reset-desk');
    await signUp(email, 'Reset Desk');
    const before = sentEmails.length;
    expect((await requestReset(email, redirectTo)).status).toBe(200);
    const token = emailedResetToken(email, before);

    const r = await openLink(olderEmailLink(token, redirectTo));
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe(`${BASE}/reset-password?token=${token}`);
  });

  it('accepts the request the mobile app sends: app origin, Desk reset page', async () => {
    const email = uniqueEmail('reset-mobile');
    await signUp(email, 'Reset Mobile');
    const before = sentEmails.length;
    const r = await requestReset(email, `${BASE}/reset-password`, 'knoqra://');
    expect(r.status).toBe(200);
    const token = emailedResetToken(email, before);

    const link = await openLink(olderEmailLink(token, `${BASE}/reset-password`));
    expect(link.headers.get('location')).toBe(`${BASE}/reset-password?token=${token}`);
  });

  it('still answers a request with no reset page', async () => {
    const email = uniqueEmail('reset-none');
    await signUp(email, 'Reset None');
    const before = sentEmails.length;
    expect((await requestReset(email)).status).toBe(200);
    expect(sentEmails.slice(before).filter((m) => m.to === email)).toHaveLength(1);
  });

  it('the token from the emailed link resets the password, once', async () => {
    const email = uniqueEmail('reset-complete');
    await signUp(email, 'Reset Complete');
    const before = sentEmails.length;
    expect((await requestReset(email, `${BASE}/reset-password`)).status).toBe(200);
    const token = emailedResetToken(email, before);
    const reset = await authPost('/api/auth/reset-password', {
      token,
      newPassword: 'a-brand-new-password-456',
    });
    expect(reset.status).toBe(200);
    const again = await authPost('/api/auth/reset-password', {
      token,
      newPassword: 'another-new-password-789',
    });
    expect(again.status).toBe(400);
  });
});

describe('the emailed reset link', () => {
  /** Every link in the latest reset email to `email` after `before`, button and raw link. */
  function emailedLinks(email: string, before: number): URL[] {
    const mail = sentEmails.slice(before).find((m) => m.to === email);
    if (!mail) throw new Error(`no reset email to ${email}`);
    const found = new Set<string>();
    for (const match of mail.text.matchAll(/https?:\/\/[^\s<>"]+/g)) found.add(match[0]);
    for (const match of (mail.html ?? '').matchAll(/href="([^"]+)"/g)) {
      found.add((match[1] ?? '').replaceAll('&amp;', '&'));
    }
    return [...found].flatMap((href) => (URL.canParse(href) ? [new URL(href)] : []));
  }

  it.each([
    ['the Desk page', `${BASE}/reset-password`],
    ['no page', undefined],
  ])('carries its token only in the fragment of the Desk reset page (%s asked)', async (_l, to) => {
    const email = uniqueEmail('reset-fragment');
    await signUp(email, 'Reset Fragment');
    const before = sentEmails.length;
    expect((await requestReset(email, to)).status).toBe(200);
    const links = emailedLinks(email, before).filter((url) => url.hash.includes('token='));
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      const token = new URLSearchParams(link.hash.slice(1)).get('token') ?? '';
      expect(token).not.toBe('');
      // Only the fragment, which a browser never sends to a server, holds the token.
      expect(`${link.origin}${link.pathname}${link.search}`).toBe(`${BASE}/reset-password`);
    }
    // No link in the email puts it anywhere a request URL would carry it.
    for (const link of emailedLinks(email, before)) {
      expect(link.pathname).not.toMatch(/reset-password\/./);
      expect(link.search).not.toContain('token');
    }
  });
});

describe('isDeskRedirect', () => {
  const AUTH_BASE = 'https://app.knoqra.test/api/auth';

  it.each([
    '/reset-password',
    'https://app.knoqra.test/reset-password',
    'https://APP.knoqra.test/reset-password?x=1',
  ])('accepts %s', (target) => {
    expect(isDeskRedirect(target, AUTH_BASE)).toBe(true);
  });

  it.each([
    'knoqra://reset-password',
    'knoqra://app.knoqra.test/reset-password',
    'exp://192.168.1.20:8081/--/reset-password',
    'http://app.knoqra.test/reset-password',
    'https://app.knoqra.test.evil.example/reset-password',
    'https://app.knoqra.test:8443/reset-password',
    'https://app.knoqra.test@evil.example/reset-password',
    '//evil.example/reset-password',
    '/\\evil.example/reset-password',
    'javascript:alert(1)',
    'data:text/html,hi',
  ])('refuses %s', (target) => {
    expect(isDeskRedirect(target, AUTH_BASE)).toBe(false);
  });

  it('refuses everything when the base URL cannot be parsed', () => {
    expect(isDeskRedirect('/reset-password', 'not a url')).toBe(false);
  });
});
