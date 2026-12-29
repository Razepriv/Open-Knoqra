import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BASE, get, PASSWORD, signUp, uniqueEmail } from './helpers';
import { type Envelope, envWith, expectLimited, fakeLimiter, send } from './rate-limit-helpers';

/*
 * Better Auth routes that check the account password or a two-factor code for a signed-in user.
 * They take from one count per user on the RL_AUTH binding, whatever address each request comes
 * from, so a session on its own cannot be used to guess the password or a code without bound.
 */

type User = { cookie: string; userId: string };

const WRONG = 'not-the-password-12';

const CHECKS: ReadonlyArray<readonly [string, Record<string, string>]> = [
  ['/api/auth/verify-password', { password: WRONG }],
  ['/api/auth/change-password', { currentPassword: WRONG, newPassword: 'another-long-password-1' }],
  ['/api/auth/two-factor/enable', { password: WRONG }],
  ['/api/auth/two-factor/disable', { password: WRONG }],
  ['/api/v1/me/two-factor/step-up', { action: 'admin-reset', password: WRONG }],
  ['/api/auth/two-factor/generate-backup-codes', { password: WRONG }],
  ['/api/auth/two-factor/verify-totp', { code: '000000' }],
  ['/api/auth/two-factor/verify-backup-code', { code: 'AAAAA-BBBBB' }],
  ['/api/auth/two-factor/verify-otp', { code: '000000' }],
];

async function newUser(label: string): Promise<User> {
  const cookie = await signUp(uniqueEmail(label));
  const body = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    user: { id: string };
  }>;
  const userId = body.data?.user.id;
  if (!userId) throw new Error('no user');
  return { cookie, userId };
}

function checkInit(cookie: string | undefined, ip: string, body: unknown): RequestInit {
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

/** A fresh client address per request, so only a count per user can stop them. */
const addressFor = (i: number) => `198.51.100.${i + 1}`;

let logs: string[] = [];

beforeAll(() => {
  expect(env.RL_AUTH).toBeUndefined();
});

afterEach(() => {
  vi.restoreAllMocks();
  logs = [];
});

describe('password and code checks with a session', () => {
  it.each(CHECKS)(
    'limits %s at the 11th check by one user, from any address',
    async (path, body) => {
      const u = await newUser('secret-check');
      const limiter = fakeLimiter(10);
      const target = envWith({ RL_AUTH: limiter.binding });
      for (let i = 0; i < 10; i += 1) {
        const { response } = await send(path, checkInit(u.cookie, addressFor(i), body), target);
        expect(response.status, `check ${i + 1}`).not.toBe(429);
      }
      const eleventh = await send(path, checkInit(u.cookie, addressFor(10), body), target);
      await expectLimited(eleventh.response);
      expect(limiter.keys).toContain(`secret-check:${u.userId}`);
    },
  );

  it('counts every check route of one user together', async () => {
    const u = await newUser('secret-check-shared');
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    for (let i = 0; i < 10; i += 1) {
      const check = CHECKS[i % CHECKS.length];
      if (!check) throw new Error('no check');
      const [path, body] = check;
      const { response } = await send(path, checkInit(u.cookie, addressFor(i), body), target);
      expect(response.status, path).not.toBe(429);
    }
    const right = { password: PASSWORD };
    const limited = await send(
      '/api/auth/verify-password',
      checkInit(u.cookie, addressFor(10), right),
      target,
    );
    // Even the right password is refused once the count is used up: the check never runs.
    await expectLimited(limited.response);
  });

  it('keeps a separate count for each user', async () => {
    const u = await newUser('secret-check-one');
    const other = await newUser('secret-check-two');
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    const body = { password: WRONG };
    for (let i = 0; i < 11; i += 1) {
      await send('/api/auth/verify-password', checkInit(u.cookie, addressFor(i), body), target);
    }
    const right = await send(
      '/api/auth/verify-password',
      checkInit(other.cookie, addressFor(0), { password: PASSWORD }),
      target,
    );
    expect(right.response.status).toBe(200);
    expect(await right.response.json()).toEqual({ status: true });
  });

  it('lets the right password through while the count lasts', async () => {
    const u = await newUser('secret-check-right');
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    const { response } = await send(
      '/api/auth/verify-password',
      checkInit(u.cookie, addressFor(0), { password: PASSWORD }),
      target,
    );
    expect(response.status).toBe(200);
    expect(limiter.keys).toEqual([`secret-check:${u.userId}`]);
  });

  it('takes nothing from a user count without a session', async () => {
    const limiter = fakeLimiter(0);
    const target = envWith({ RL_AUTH: limiter.binding });
    const { response } = await send(
      '/api/auth/verify-password',
      checkInit(undefined, addressFor(0), { password: WRONG }),
      target,
    );
    expect(response.status).toBe(401);
    expect(limiter.keys).toEqual([]);
  });

  it('counts a code entered while signing in per address only, as before', async () => {
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    const ip = addressFor(30);
    await send('/api/auth/two-factor/verify-totp', checkInit(undefined, ip, { code: '0' }), target);
    expect(limiter.keys).toEqual([`auth:two-factor/verify-totp:${ip}`]);
  });

  it('logs the rule and the route of a limited check, never the user id', async () => {
    const u = await newUser('secret-check-log');
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    const target = envWith({ RL_AUTH: fakeLimiter(0).binding });
    const { response } = await send(
      '/api/auth/verify-password',
      checkInit(u.cookie, addressFor(0), { password: WRONG }),
      target,
    );
    expect(response.status).toBe(429);
    const hit = logs.filter((line) => line.includes('rate_limit.hit'));
    expect(hit).toHaveLength(1);
    expect(JSON.parse(hit[0] ?? '{}')).toMatchObject({
      level: 'warn',
      rule: 'secret_check',
      route: '/api/auth/verify-password',
    });
    expect(logs.join('\n')).not.toContain(u.userId);
  });
});
