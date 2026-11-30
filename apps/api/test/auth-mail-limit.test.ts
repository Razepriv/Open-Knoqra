import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sentEmails } from '../src/lib/email';
import { BASE, signUp, uniqueEmail } from './helpers';
import { brokenLimiter, envWith, expectLimited, fakeLimiter, send } from './rate-limit-helpers';

/*
 * The auth routes that email the address in the request (a reset link, the link that confirms a
 * new account's address, or a fresh confirmation link) also count per recipient on the RL_AUTH
 * binding, so requests from many client addresses cannot flood one inbox or spend the shared email
 * quota on it.
 */

function mailInit(ip: string, body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, 'cf-connecting-ip': ip },
    body: JSON.stringify(body),
  };
}

const resetFor = (email: string) => ({ email, redirectTo: '/reset-password' });

/** A fresh client address per request, so only a count per recipient can stop them. */
const addressFor = (i: number) => `203.0.113.${i + 1}`;

function mailsTo(email: string, since: number): number {
  return sentEmails.slice(since).filter((m) => m.to === email).length;
}

/** The same `rate_limited` envelope as every other limit (auth-limited-shape.test.ts). */
const expectMailLimited = expectLimited;

beforeAll(() => {
  expect(env.RL_AUTH).toBeUndefined();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mail to one recipient', () => {
  it('limits reset links to one address at the 11th request, from any address', async () => {
    const email = uniqueEmail('mail-reset');
    await signUp(email);
    const before = sentEmails.length;
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    for (let i = 0; i < 10; i += 1) {
      const { response } = await send(
        '/api/auth/request-password-reset',
        mailInit(addressFor(i), resetFor(email)),
        target,
      );
      expect(response.status, `request ${i + 1}`).toBe(200);
    }
    const eleventh = await send(
      '/api/auth/request-password-reset',
      mailInit(addressFor(10), resetFor(email)),
      target,
    );
    await expectMailLimited(eleventh.response);
    expect(mailsTo(email, before)).toBe(10);
  });

  it('limits fresh confirmation links to one unconfirmed account at the 11th request', async () => {
    const email = uniqueEmail('mail-confirm');
    await signUp(email);
    const before = sentEmails.length;
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    // No session: Better Auth mails a link to any unconfirmed account named in the body.
    for (let i = 0; i < 10; i += 1) {
      const { response } = await send(
        '/api/auth/send-verification-email',
        mailInit(addressFor(i), { email }),
        target,
      );
      expect(response.status, `request ${i + 1}`).toBe(200);
    }
    const eleventh = await send(
      '/api/auth/send-verification-email',
      mailInit(addressFor(10), { email }),
      target,
    );
    await expectMailLimited(eleventh.response);
    expect(mailsTo(email, before)).toBe(10);
  });

  it('counts the address in any letter case', async () => {
    const email = uniqueEmail('mail-case');
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    for (let i = 0; i < 10; i += 1) {
      const spelled = i % 2 === 0 ? email.toUpperCase() : email;
      const { response } = await send(
        '/api/auth/request-password-reset',
        mailInit(addressFor(i), resetFor(spelled)),
        target,
      );
      expect(response.status).toBe(200);
    }
    const eleventh = await send(
      '/api/auth/request-password-reset',
      mailInit(addressFor(10), resetFor(email)),
      target,
    );
    await expectMailLimited(eleventh.response);
  });

  it('answers the same for an address with no account, so the limit tells nothing', async () => {
    const email = uniqueEmail('mail-nobody');
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    for (let i = 0; i < 10; i += 1) {
      const { response } = await send(
        '/api/auth/request-password-reset',
        mailInit(addressFor(i), resetFor(email)),
        target,
      );
      expect(response.status).toBe(200);
    }
    const eleventh = await send(
      '/api/auth/request-password-reset',
      mailInit(addressFor(10), resetFor(email)),
      target,
    );
    await expectMailLimited(eleventh.response);
  });

  it('counts sign-ups and reset requests for one address together', async () => {
    const email = uniqueEmail('mail-sign-up');
    const before = sentEmails.length;
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    for (let i = 0; i < 10; i += 1) {
      await send(
        '/api/auth/request-password-reset',
        mailInit(addressFor(i), resetFor(email)),
        target,
      );
    }
    const signUpBody = {
      email,
      password: 'a-long-enough-password-1',
      name: 'Mail Limit',
      acceptTerms: true,
    };
    const limited = await send(
      '/api/auth/sign-up/email',
      mailInit(addressFor(10), signUpBody),
      target,
    );
    await expectMailLimited(limited.response);
    expect(mailsTo(email, before)).toBe(0);
  });

  it('keeps the address itself out of the limit key', async () => {
    const email = uniqueEmail('mail-key');
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    await send(
      '/api/auth/request-password-reset',
      mailInit(addressFor(0), resetFor(email)),
      target,
    );
    const mailKeys = limiter.keys.filter((key) => key.startsWith('auth-mail:'));
    expect(mailKeys).toHaveLength(1);
    expect(mailKeys[0]).toMatch(/^auth-mail:[0-9a-f]{64}$/);
    expect(limiter.keys.join('\n')).not.toContain(email.split('@')[0]);
  });

  it('does not count another address', async () => {
    const email = uniqueEmail('mail-one');
    const other = uniqueEmail('mail-two');
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    for (let i = 0; i < 11; i += 1) {
      await send(
        '/api/auth/request-password-reset',
        mailInit(addressFor(i), resetFor(email)),
        target,
      );
    }
    const { response } = await send(
      '/api/auth/request-password-reset',
      mailInit(addressFor(11), resetFor(other)),
      target,
    );
    expect(response.status).toBe(200);
  });

  it('takes nothing for a sign-up refused for the missing terms tick', async () => {
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    const ip = addressFor(40);
    const body = {
      email: uniqueEmail('mail-terms'),
      password: 'a-long-enough-password-1',
      name: 'X',
    };
    const { response } = await send('/api/auth/sign-up/email', mailInit(ip, body), target);
    expect(response.status).toBe(400);
    expect(limiter.keys).toEqual([`auth:sign-up/email:${ip}`]);
  });

  it('logs the rule and the route of a limited request, never the address', async () => {
    const email = uniqueEmail('mail-log');
    const logs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    // Refuses only the per-recipient count, so the per-address count lets the request in.
    const recipientOnly: RateLimit = {
      limit: async ({ key }) => ({ success: !key.startsWith('auth-mail:') }),
    };
    const { response } = await send(
      '/api/auth/request-password-reset',
      mailInit(addressFor(50), resetFor(email)),
      envWith({ RL_AUTH: recipientOnly }),
    );
    await expectMailLimited(response);
    const hit = logs.filter((line) => line.includes('rate_limit.hit'));
    expect(hit).toHaveLength(1);
    expect(JSON.parse(hit[0] ?? '{}')).toMatchObject({
      level: 'warn',
      rule: 'auth_mail',
      route: '/api/auth/request-password-reset',
    });
    expect(logs.join('\n')).not.toContain(email.split('@')[0]);
  });

  it('fails open when the binding throws: the reset link still goes out', async () => {
    const email = uniqueEmail('mail-broken');
    await signUp(email);
    const before = sentEmails.length;
    const { response } = await send(
      '/api/auth/request-password-reset',
      mailInit(addressFor(60), resetFor(email)),
      envWith({ RL_AUTH: brokenLimiter }),
    );
    expect(response.status).toBe(200);
    expect(mailsTo(email, before)).toBe(1);
  });
});
