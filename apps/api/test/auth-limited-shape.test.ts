import { env } from 'cloudflare:workers';
import { createDb, twoFactor, user } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createAuth } from '../src/auth/auth';
import type { Env } from '../src/env';
import { TWO_FACTOR_LOCK_SECONDS } from '../src/lib/rate-limit';
import { api, BASE, PASSWORD, signUp, uniqueEmail, withAdminDb } from './helpers';
import { envWith, expectLimited, fakeLimiter, send } from './rate-limit-helpers';
import { currentCode } from './totp-helpers';

/*
 * Every 429 on /api/auth answers in one shape, the `rate_limited` envelope with Retry-After, as
 * every other limit of the API does: the durable per-address limit, the per-recipient mail limit
 * (decided inside Better Auth's hooks), Better Auth's own in-memory limiter (deployed environments
 * only) and the two-factor lock after too many wrong codes. The Desk and the app then read one
 * shape.
 */

type Envelope = { data: null; error: { code: string; message: string } };

function postInit(ip: string, body: unknown, cookie = ''): RequestInit {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: BASE,
      'cf-connecting-ip': ip,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  };
}

/** A client address no other test uses, so Better Auth's per-isolate counts start at zero. */
function freshIp(): string {
  const n = crypto.getRandomValues(new Uint8Array(2));
  return `198.51.${n[0]}.${n[1]}`;
}

/** As in staging and production: Better Auth's own limiter is on there. */
function deployedEnv(): Env {
  return { ...env, APP_ENV: 'staging' } as unknown as Env;
}

function cookieNamed(response: Response, part: string): string {
  return (
    response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.includes(part) && !c.endsWith('=')) ?? ''
  );
}

describe('429 on /api/auth', () => {
  it('the durable per-address limit answers the envelope', async () => {
    const target = envWith({ RL_AUTH: fakeLimiter(0).binding });
    const { response } = await send(
      '/api/auth/sign-in/email',
      postInit(freshIp(), { email: uniqueEmail('limited'), password: PASSWORD }),
      target,
    );
    await expectLimited(response);
  });

  it('the per-recipient mail limit answers the envelope', async () => {
    const email = uniqueEmail('shape-mail');
    const target = envWith({ RL_AUTH: fakeLimiter(1).binding });
    const body = { email, redirectTo: '/reset-password' };
    // A new client address each time: only the count for the recipient can stop the second.
    const first = await send('/api/auth/request-password-reset', postInit(freshIp(), body), target);
    expect(first.response.status).toBe(200);
    const second = await send(
      '/api/auth/request-password-reset',
      postInit(freshIp(), body),
      target,
    );
    await expectLimited(second.response);
  });

  it("Better Auth's own limiter answers the envelope", async () => {
    const ip = freshIp();
    const body = { email: uniqueEmail('shape-memory'), password: 'not-the-password-123' };
    const statuses: number[] = [];
    let limited: Response | undefined;
    // Better Auth allows three sign-in attempts per address in ten seconds.
    for (let i = 0; i < 4 && !limited; i += 1) {
      const { response } = await send('/api/auth/sign-in/email', postInit(ip, body), deployedEnv());
      statuses.push(response.status);
      if (response.status === 429) limited = response;
      else await response.body?.cancel();
    }
    expect(statuses).toEqual([401, 401, 401, 429]);
    if (!limited) throw new Error('no 429');
    expect(limited.headers.get('x-retry-after')).toBeNull();
    await expectLimited(limited);
  });

  it('the two-factor lock after wrong codes answers the envelope, with its own wait', async () => {
    const email = uniqueEmail('shape-locked');
    const cookie = await signUp(email);
    const [row] = await withAdminDb((db) =>
      db
        .update(user)
        .set({ emailVerified: true })
        .where(eq(user.email, email))
        .returning({ id: user.id }),
    );
    if (!row) throw new Error('the account was not created');
    const ip = freshIp();
    const on = await api(
      '/api/auth/two-factor/enable',
      postInit(ip, { password: PASSWORD }, cookie),
    );
    expect(on.status).toBe(200);
    const { totpURI } = (await on.json()) as { totpURI: string };
    const first = await api(
      '/api/auth/two-factor/verify-totp',
      postInit(ip, { code: await currentCode(totpURI) }, cookie),
    );
    expect(first.status).toBe(200);
    // As after ten wrong codes in a row.
    await withAdminDb((db) =>
      db
        .update(twoFactor)
        .set({ lockedUntil: new Date(Date.now() + 15 * 60_000) })
        .where(eq(twoFactor.userId, row.id)),
    );

    const password = await api(
      '/api/auth/sign-in/email',
      postInit(ip, { email, password: PASSWORD }),
    );
    expect(password.status).toBe(200);
    const challenge = cookieNamed(password, 'two_factor');
    const locked = await api(
      '/api/auth/two-factor/verify-totp',
      postInit(ip, { code: await currentCode(totpURI) }, challenge),
    );
    expect(locked.status).toBe(429);
    expect(locked.headers.get('retry-after')).toBe('900');
    expect((await locked.json()) as Envelope).toEqual({
      data: null,
      error: {
        code: 'rate_limited',
        message: 'Too many wrong codes. Wait 15 minutes and try again.',
      },
    });
  });

  it('the two-factor lock lasts as long as the wait the 429 names', async () => {
    const handle = createDb(env.DATABASE_URL as string);
    try {
      const context = await createAuth(env as unknown as Env, handle.db).$context;
      const options = context.getPlugin('two-factor')?.options as
        | { accountLockout?: { durationSeconds?: number } }
        | undefined;
      expect(options?.accountLockout?.durationSeconds).toBe(TWO_FACTOR_LOCK_SECONDS);
      expect(TWO_FACTOR_LOCK_SECONDS).toBe(900);
    } finally {
      await handle.close();
    }
  });
});
