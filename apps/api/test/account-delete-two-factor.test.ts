import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { twoFactor, user } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  DELETE_CODE_HEADER,
  deleteTwoFactorOn,
  withoutTwoFactorChallenge,
} from '../src/account/second-factor';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { withExtensions } from '../src/extensions';
import { logger } from '../src/lib/logger';
import { TWO_FACTOR_LOCK_SECONDS, TWO_FACTOR_MAX_FAILED_CODES } from '../src/lib/rate-limit';
import { api, BASE, get, PASSWORD, signUp, uniqueEmail, withAdminDb } from './helpers';
import { currentCode } from './totp-helpers';

/**
 * While ACCOUNT_DELETE_TWO_FACTOR is on, deleting an account with two-factor on needs a code from
 * the authenticator app or a backup code besides the password, checked as at sign-in: the same
 * codes, a backup code used up, and the same lock after too many wrong codes in a row. With
 * two-factor off, the password is enough. While the switch is off (unset, `off`, or a value it
 * does not know), deletion is as before: the password alone, and a code is ignored.
 */

type Answer = { data: { deleted?: true } | null; error: { code: string; message: string } | null };

/** The switch as most tests here set it. */
const ON = 'on';

/** The core Worker with ACCOUNT_DELETE_TWO_FACTOR set to `flag`, or left out (`null`). */
async function send(path: string, init: RequestInit, flag: string | null): Promise<Response> {
  const { ACCOUNT_DELETE_TWO_FACTOR: _, ...rest } = env as unknown as Env;
  const bindings = withExtensions(
    (flag === null ? rest : { ...rest, ACCOUNT_DELETE_TWO_FACTOR: flag }) as Env,
    [],
  );
  const ctx = createExecutionContext();
  const response = await createApp([]).fetch(new Request(`${BASE}${path}`, init), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function authPost(
  path: string,
  cookie: string,
  body: unknown,
  flag: string | null = ON,
): Promise<Response> {
  return send(
    path,
    {
      method: 'POST',
      headers: { cookie, origin: BASE, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    flag,
  );
}

/**
 * `DELETE /api/v1/me`. `asksForCode` sends DELETE_CODE_HEADER, as the Desk and new app builds do;
 * without it the request is an app build in the stores, or a Desk tab opened before the change.
 */
function deleteMe(
  cookie: string,
  body: { password: string; code?: string },
  { flag = ON, asksForCode = true }: { flag?: string | null; asksForCode?: boolean } = {},
): Promise<Response> {
  return send(
    '/api/v1/me',
    {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
        cookie,
        ...(asksForCode ? { [DELETE_CODE_HEADER]: '1' } : {}),
      },
      body: JSON.stringify(body),
    },
    flag,
  );
}

async function answer(r: Response): Promise<Answer> {
  return (await r.json()) as Answer;
}

async function userIdOf(cookie: string): Promise<string> {
  const me = (await (await get('/api/v1/me', cookie)).json()) as {
    data: { user: { id: string } } | null;
  };
  const id = me.data?.user.id;
  if (!id) throw new Error('not signed in');
  return id;
}

interface TwoFactorUser {
  email: string;
  userId: string;
  cookie: string;
  totpURI: string;
  backupCodes: string[];
}

/** Signs up and turns two-factor on as Settings, Security does. */
async function withTwoFactor(label: string): Promise<TwoFactorUser> {
  const email = uniqueEmail(label);
  const first = await signUp(email);
  const userId = await userIdOf(first);
  await withAdminDb((db) =>
    db.update(user).set({ emailVerified: true }).where(eq(user.id, userId)),
  );
  const enable = await authPost('/api/auth/two-factor/enable', first, { password: PASSWORD });
  expect(enable.status).toBe(200);
  const { totpURI, backupCodes } = (await enable.json()) as {
    totpURI: string;
    backupCodes: string[];
  };
  const verify = await authPost('/api/auth/two-factor/verify-totp', first, {
    code: await currentCode(totpURI),
  });
  expect(verify.status).toBe(200);
  const cookie =
    verify.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.includes('session_token') && !c.endsWith('=')) ?? '';
  expect(cookie).not.toBe('');
  return { email, userId, cookie, totpURI, backupCodes };
}

/** The pending two-factor sign-in after the password, as the sign-in screen starts it. */
async function passwordStep(email: string): Promise<string> {
  const r = await api('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { origin: BASE, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(r.status).toBe(200);
  const challenge =
    r.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.includes('two_factor') && !c.endsWith('=')) ?? '';
  expect(challenge).not.toBe('');
  return challenge;
}

/** A six-digit code that is not the one the app shows now. */
async function wrongCode(totpURI: string): Promise<string> {
  const right = await currentCode(totpURI);
  return right
    .split('')
    .map((d) => String((Number(d) + 5) % 10))
    .join('');
}

const userExists = (userId: string) =>
  withAdminDb(async (db) => (await db.select().from(user).where(eq(user.id, userId))).length > 0);

const lockState = (userId: string) =>
  withAdminDb(async (db) => {
    const [row] = await db
      .select({
        count: twoFactor.failedVerificationCount,
        lockedUntil: twoFactor.lockedUntil,
        backupCodes: twoFactor.backupCodes,
      })
      .from(twoFactor)
      .where(eq(twoFactor.userId, userId));
    if (!row) throw new Error('no two-factor row');
    return row;
  });

describe('DELETE /api/v1/me with two-factor on', () => {
  it('asks for a code, refuses a wrong one, and deletes with the right one', async () => {
    const account = await withTwoFactor('del-2fa-totp');

    const missing = await deleteMe(account.cookie, { password: PASSWORD });
    expect(missing.status).toBe(400);
    expect((await answer(missing)).error).toEqual({
      code: 'invalid_two_factor_code',
      message: 'Enter a code from your authenticator app, or a backup code.',
    });
    // A request without a code is no attempt.
    expect((await lockState(account.userId)).count).toBe(0);

    const wrong = await deleteMe(account.cookie, {
      password: PASSWORD,
      code: await wrongCode(account.totpURI),
    });
    expect(wrong.status).toBe(400);
    expect((await answer(wrong)).error).toEqual({
      code: 'invalid_two_factor_code',
      message: 'That code is not right. Try again, or use a backup code.',
    });
    expect((await lockState(account.userId)).count).toBe(1);
    expect(await userExists(account.userId)).toBe(true);

    const right = await deleteMe(account.cookie, {
      password: PASSWORD,
      code: await currentCode(account.totpURI),
    });
    expect(right.status).toBe(200);
    expect((await answer(right)).data).toEqual({ deleted: true });
    expect(await userExists(account.userId)).toBe(false);
  });

  it('takes a code typed with spaces, as the app shows it', async () => {
    const account = await withTwoFactor('del-2fa-spaces');
    const code = await currentCode(account.totpURI);
    const r = await deleteMe(account.cookie, {
      password: PASSWORD,
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
    });
    expect(r.status).toBe(200);
    expect(await userExists(account.userId)).toBe(false);
  });

  it('gives a session no other way to try codes while two-factor is on', async () => {
    const account = await withTwoFactor('del-2fa-no-oracle');
    for (const [path, code] of [
      ['/api/auth/two-factor/verify-totp', await currentCode(account.totpURI)],
      ['/api/auth/two-factor/verify-backup-code', account.backupCodes[0] ?? ''],
      ['/api/auth/two-factor/verify-otp', '000000'],
    ] as const) {
      const r = await authPost(path, account.cookie, { code });
      expect(r.status, path).toBe(403);
      expect(((await r.json()) as { code?: string }).code, path).toBe('TWO_FACTOR_ALREADY_ON');
    }
    // Nothing was checked: no count, and the backup code is still there to use.
    expect((await lockState(account.userId)).count).toBe(0);
    const ok = await deleteMe(account.cookie, {
      password: PASSWORD,
      code: account.backupCodes[0] ?? '',
    });
    expect(ok.status).toBe(200);
  });

  it('still finishes a sign-in with a code', async () => {
    const account = await withTwoFactor('del-2fa-sign-in');
    const r = await authPost(
      '/api/auth/two-factor/verify-totp',
      await passwordStep(account.email),
      { code: await currentCode(account.totpURI) },
    );
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(true);
  });

  it('checks the password first and never uses up a backup code on a wrong password', async () => {
    const account = await withTwoFactor('del-2fa-password-first');
    const [backup] = account.backupCodes;
    if (!backup) throw new Error('no backup codes');
    const before = (await lockState(account.userId)).backupCodes;

    const r = await deleteMe(account.cookie, { password: 'not-the-password', code: backup });
    expect(r.status).toBe(400);
    expect((await answer(r)).error?.code).toBe('invalid_password');
    expect((await lockState(account.userId)).backupCodes).toBe(before);

    // The backup code still works, and is the one thing that confirms the deletion.
    const ok = await deleteMe(account.cookie, { password: PASSWORD, code: ` ${backup} ` });
    expect(ok.status).toBe(200);
    expect(await userExists(account.userId)).toBe(false);
  });

  it('takes a backup code once', async () => {
    const account = await withTwoFactor('del-2fa-backup-once');
    const [backup] = account.backupCodes;
    if (!backup) throw new Error('no backup codes');
    // Spend it at the sign-in code step.
    const used = await authPost(
      '/api/auth/two-factor/verify-backup-code',
      await passwordStep(account.email),
      { code: backup },
    );
    expect(used.status).toBe(200);

    const again = await deleteMe(account.cookie, { password: PASSWORD, code: backup });
    expect(again.status).toBe(400);
    expect((await answer(again)).error?.code).toBe('invalid_two_factor_code');
    expect(await userExists(account.userId)).toBe(true);
  });

  it('locks the codes after too many wrong ones, shared with sign-in, until the lock ends', async () => {
    const account = await withTwoFactor('del-2fa-lock');
    // Wrong sign-in codes count toward the same lock.
    await withAdminDb((db) =>
      db
        .update(twoFactor)
        .set({ failedVerificationCount: TWO_FACTOR_MAX_FAILED_CODES - 1 })
        .where(eq(twoFactor.userId, account.userId)),
    );
    const last = await deleteMe(account.cookie, {
      password: PASSWORD,
      code: await wrongCode(account.totpURI),
    });
    expect(last.status).toBe(400);
    const locked = await lockState(account.userId);
    expect(locked.count).toBe(TWO_FACTOR_MAX_FAILED_CODES);
    const lockMs = (locked.lockedUntil?.getTime() ?? 0) - Date.now();
    expect(lockMs).toBeGreaterThan((TWO_FACTOR_LOCK_SECONDS - 60) * 1000);
    expect(lockMs).toBeLessThanOrEqual(TWO_FACTOR_LOCK_SECONDS * 1000);

    // Even the right code waits for the lock.
    const refused = await deleteMe(account.cookie, {
      password: PASSWORD,
      code: await currentCode(account.totpURI),
    });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe(String(TWO_FACTOR_LOCK_SECONDS));
    expect((await answer(refused)).error).toEqual({
      code: 'rate_limited',
      message: 'Too many wrong codes. Wait 15 minutes and try again.',
    });
    expect(await userExists(account.userId)).toBe(true);

    // The lock deletion set holds at the sign-in code step too, even for the right code.
    const signIn = await authPost(
      '/api/auth/two-factor/verify-totp',
      await passwordStep(account.email),
      { code: await currentCode(account.totpURI) },
    );
    expect(signIn.status).toBe(429);
    expect(signIn.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false);
    // The lock's own answer, not a request limit.
    expect((await answer(signIn)).error?.message).toBe(
      'Too many wrong codes. Wait 15 minutes and try again.',
    );

    // Once the lock has ended, the count starts again and the right code deletes.
    await withAdminDb((db) =>
      db
        .update(twoFactor)
        .set({ lockedUntil: new Date(Date.now() - 1000) })
        .where(eq(twoFactor.userId, account.userId)),
    );
    const ok = await deleteMe(account.cookie, {
      password: PASSWORD,
      code: await currentCode(account.totpURI),
    });
    expect(ok.status).toBe(200);
    expect(await userExists(account.userId)).toBe(false);
  });
});

describe('DELETE /api/v1/me from a client that cannot ask for the code', () => {
  it('says where else to delete the account, and still needs the code', async () => {
    const account = await withTwoFactor('del-2fa-old-client');
    // An app build in the stores sends only the password, and no header.
    const old = await deleteMe(account.cookie, { password: PASSWORD }, { asksForCode: false });
    expect(old.status).toBe(400);
    const { error } = await answer(old);
    expect(error?.code).toBe('invalid_two_factor_code');
    expect(error?.message).toBe(
      'Deleting this account needs a two-factor code, and this version cannot ask for it. Update the app or reload the page, then try again. You can also delete your account in Settings in the Desk.',
    );
    expect(await userExists(account.userId)).toBe(true);

    // Only `1` says the client can ask.
    const other = await send(
      '/api/v1/me',
      {
        method: 'DELETE',
        headers: {
          'content-type': 'application/json',
          cookie: account.cookie,
          [DELETE_CODE_HEADER]: 'yes',
        },
        body: JSON.stringify({ password: PASSWORD }),
      },
      ON,
    );
    expect((await answer(other)).error?.message).toContain('Update the app');

    // The header changes only that wording: a wrong code is refused alike, a right one deletes.
    const wrong = await deleteMe(
      account.cookie,
      { password: PASSWORD, code: await wrongCode(account.totpURI) },
      { asksForCode: false },
    );
    expect(wrong.status).toBe(400);
    expect((await answer(wrong)).error).toEqual({
      code: 'invalid_two_factor_code',
      message: 'That code is not right. Try again, or use a backup code.',
    });
    const right = await deleteMe(
      account.cookie,
      { password: PASSWORD, code: await currentCode(account.totpURI) },
      { asksForCode: false },
    );
    expect(right.status).toBe(200);
    expect(await userExists(account.userId)).toBe(false);
  });
});

describe('ACCOUNT_DELETE_TWO_FACTOR off', () => {
  it.each([
    ['unset', null],
    ['blank', ''],
    ['off', 'off'],
    ['a value it does not know', 'yes'],
  ])(
    'when %s, deletes with the password alone, as an app build in the stores sends it',
    async (_, flag) => {
      const account = await withTwoFactor('del-2fa-switch-off');
      const r = await deleteMe(
        account.cookie,
        { password: PASSWORD },
        { flag, asksForCode: false },
      );
      expect(r.status).toBe(200);
      expect((await answer(r)).data).toEqual({ deleted: true });
      expect(await userExists(account.userId)).toBe(false);
    },
  );

  it('ignores a code, even a wrong one, and counts nothing', async () => {
    const account = await withTwoFactor('del-2fa-switch-off-code');
    const wrong = await wrongCode(account.totpURI);
    // A wrong password is still refused first, and the code is not looked at.
    const refused = await deleteMe(
      account.cookie,
      { password: 'not-the-password', code: wrong },
      { flag: null },
    );
    expect((await answer(refused)).error?.code).toBe('invalid_password');
    expect((await lockState(account.userId)).count).toBe(0);
    const r = await deleteMe(account.cookie, { password: PASSWORD, code: wrong }, { flag: 'off' });
    expect(r.status).toBe(200);
    expect(await userExists(account.userId)).toBe(false);
  });

  it('lets a signed-in user check codes as before', async () => {
    const account = await withTwoFactor('del-2fa-switch-off-verify');
    const r = await authPost(
      '/api/auth/two-factor/verify-totp',
      account.cookie,
      { code: await currentCode(account.totpURI) },
      null,
    );
    expect(r.status).toBe(200);
  });

  it('is read in any case and with spaces, and a value it does not know is logged', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(deleteTwoFactorOn({ ACCOUNT_DELETE_TWO_FACTOR: 'on' })).toBe(true);
      expect(deleteTwoFactorOn({ ACCOUNT_DELETE_TWO_FACTOR: ' ON ' })).toBe(true);
      expect(deleteTwoFactorOn({})).toBe(false);
      expect(deleteTwoFactorOn({ ACCOUNT_DELETE_TWO_FACTOR: '' })).toBe(false);
      expect(deleteTwoFactorOn({ ACCOUNT_DELETE_TWO_FACTOR: ' Off' })).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      expect(deleteTwoFactorOn({ ACCOUNT_DELETE_TWO_FACTOR: 'true' })).toBe(false);
      expect(warn).toHaveBeenCalledWith('account.delete_two_factor_flag_invalid', { length: 4 });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('DELETE /api/v1/me with two-factor off', () => {
  it('needs only the password, and ignores a code', async () => {
    const cookie = await signUp(uniqueEmail('del-no-2fa'));
    const userId = await userIdOf(cookie);
    const r = await deleteMe(cookie, { password: PASSWORD, code: '123456' });
    expect(r.status).toBe(200);
    expect(await userExists(userId)).toBe(false);
  });
});

describe('withoutTwoFactorChallenge', () => {
  it('leaves out a pending two-factor sign-in under any prefix, and keeps the rest', () => {
    const headers = new Headers({
      cookie:
        'better-auth.session_token=abc; better-auth.two_factor=xyz; __Secure-better-auth.two_factor=q; theme=dark',
      authorization: 'Bearer t',
    });
    const kept = withoutTwoFactorChallenge(headers);
    expect(kept.get('cookie')).toBe('better-auth.session_token=abc; theme=dark');
    expect(kept.get('authorization')).toBe('Bearer t');
    // The request's own headers are untouched.
    expect(headers.get('cookie')).toContain('two_factor');
  });

  it('drops the header when nothing else is left', () => {
    const kept = withoutTwoFactorChallenge(new Headers({ cookie: 'better-auth.two_factor=xyz' }));
    expect(kept.has('cookie')).toBe(false);
    expect(withoutTwoFactorChallenge(new Headers()).has('cookie')).toBe(false);
  });
});
