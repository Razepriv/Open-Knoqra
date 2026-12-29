import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { passkey, session, twoFactor, user, verification } from '@knoqra/db';
import { and, eq, like, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { TWO_FACTOR_ALREADY_ON, TWO_FACTOR_SIGN_IN_REQUIRED } from '../src/auth/auth';
import { passkeyTooLate } from '../src/auth/passkeys';
import {
  openStepUp,
  rememberBackupSignIn,
  rememberTotpCode,
  STEP_UP_HEADER,
  TWO_FACTOR_CODE_REQUIRED,
  twoFactorStepUpOn,
} from '../src/auth/step-up';
import type { Env } from '../src/env';
import { withExtensions } from '../src/extensions';
import { sentEmails } from '../src/lib/email';
import { logger } from '../src/lib/logger';
import { TWO_FACTOR_LOCK_SECONDS, TWO_FACTOR_MAX_FAILED_CODES } from '../src/lib/rate-limit';
import { api, BASE, get, PASSWORD, signIn, signUp, uniqueEmail, withAdminDb } from './helpers';
import {
  type CeremonyChoices,
  mergeCookies,
  type PasskeyOptions,
  SoftPasskey,
} from './passkey-helpers';
import { currentCode } from './totp-helpers';

/**
 * While TWO_FACTOR_STEP_UP is on, turning two-factor off, making new backup codes and adding a
 * passkey need a code typed for that one change (`POST /api/v1/me/two-factor/step-up`), not only
 * the password and a session that once passed two-factor. The door it opens works once, for one
 * action, one session and the client holding its token, for five minutes. While the switch is off,
 * all three are as before: the password alone.
 */

interface Flags {
  stepUp?: string | null;
  deleteCode?: string | null;
}
const ON: Flags = { stepUp: 'on' };
const OFF: Flags = { stepUp: null };

const DISABLE = '/api/auth/two-factor/disable';
const NEW_CODES = '/api/auth/two-factor/generate-backup-codes';
const STEP_UP = '/api/v1/me/two-factor/step-up';
const CODE_NEEDED = 'Enter a code from your authenticator app, or a backup code.';
const CODE_NOT_RIGHT = 'That code is not right. Try again, or use a backup code.';
const CODE_REUSED =
  'That code was just used. Wait for the next code in your authenticator app, or use a backup code.';

type Answer<T> = { data: T | null; error: { code: string; message: string } | null };

/** The core Worker with the two switches as `flags` says (left out when null). */
async function send(path: string, init: RequestInit, flags: Flags): Promise<Response> {
  const {
    TWO_FACTOR_STEP_UP: _stepUp,
    ACCOUNT_DELETE_TWO_FACTOR: _deleteCode,
    ...rest
  } = env as unknown as Env;
  const bindings = withExtensions(
    {
      ...rest,
      ...(flags.stepUp ? { TWO_FACTOR_STEP_UP: flags.stepUp } : {}),
      ...(flags.deleteCode ? { ACCOUNT_DELETE_TWO_FACTOR: flags.deleteCode } : {}),
    } as Env,
    [],
  );
  const ctx = createExecutionContext();
  const response = await createApp([]).fetch(new Request(`${BASE}${path}`, init), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function postJson(
  path: string,
  cookie: string,
  body: unknown,
  { flags = ON, headers = {} }: { flags?: Flags; headers?: Record<string, string> } = {},
): Promise<Response> {
  return send(
    path,
    {
      method: 'POST',
      headers: { cookie, origin: BASE, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    flags,
  );
}

/** A change sent with a door's token, as the Desk sends it. */
function withDoor(path: string, cookie: string, token: string, flags: Flags = ON) {
  return postJson(
    path,
    cookie,
    { password: PASSWORD },
    { flags, headers: { [STEP_UP_HEADER]: token } },
  );
}

function stepUp(
  cookie: string,
  body: { action: string; password?: string; code?: string },
  flags: Flags = ON,
): Promise<Response> {
  return postJson(STEP_UP, cookie, { password: PASSWORD, ...body }, { flags });
}

async function errorCode(r: Response): Promise<string | undefined> {
  const body = (await r.json()) as { code?: string; error?: { code?: string } | null };
  return body.code ?? body.error?.code ?? undefined;
}

function cookieNamed(response: Response, part: string): string {
  return (
    response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.includes(part) && !c.endsWith('=')) ?? ''
  );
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
  /** The code that turned two-factor on (a sign-in code, as far as the step-up is concerned). */
  setupCode: string;
}

/** Signs up and turns two-factor on as Settings, Security does. */
async function withTwoFactor(label: string): Promise<TwoFactorUser> {
  const email = uniqueEmail(label);
  const first = await signUp(email);
  const userId = await userIdOf(first);
  await withAdminDb((db) =>
    db.update(user).set({ emailVerified: true }).where(eq(user.id, userId)),
  );
  const enable = await postJson('/api/auth/two-factor/enable', first, { password: PASSWORD });
  expect(enable.status).toBe(200);
  const { totpURI, backupCodes } = (await enable.json()) as {
    totpURI: string;
    backupCodes: string[];
  };
  const setupCode = await currentCode(totpURI);
  const verify = await postJson('/api/auth/two-factor/verify-totp', first, { code: setupCode });
  expect(verify.status).toBe(200);
  const cookie = cookieNamed(verify, 'session_token');
  expect(cookie).not.toBe('');
  return { email, userId, cookie, totpURI, backupCodes, setupCode };
}

/** The pending two-factor sign-in after the password, as the sign-in screen starts it. */
async function passwordStep(email: string): Promise<string> {
  const r = await api('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { origin: BASE, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(r.status).toBe(200);
  const challenge = cookieNamed(r, 'two_factor');
  expect(challenge).not.toBe('');
  return challenge;
}

/** A new session signed in with the password and then `code` on `path`. */
async function signInWith(
  email: string,
  path: '/api/auth/two-factor/verify-totp' | '/api/auth/two-factor/verify-backup-code',
  code: string,
  extra: Record<string, unknown> = {},
): Promise<{ cookie: string; response: Response }> {
  const response = await postJson(path, await passwordStep(email), { code, ...extra });
  expect(response.status).toBe(200);
  const cookie = cookieNamed(response, 'session_token');
  expect(cookie).not.toBe('');
  return { cookie, response };
}

/** Opens a door with `code` and returns its token. */
async function door(cookie: string, action: string, code: string): Promise<string> {
  const r = await stepUp(cookie, { action, code });
  const body = (await r.json()) as Answer<{ token: string; expiresInSeconds: number }>;
  expect({ status: r.status, error: body.error }).toEqual({ status: 200, error: null });
  expect(body.data?.expiresInSeconds).toBe(300);
  const token = body.data?.token;
  if (!token) throw new Error('no token');
  return token;
}

/** A six-digit code that is not the one the app shows now, nor the next one. */
async function wrongCode(totpURI: string): Promise<string> {
  const taken = new Set([
    await currentCode(totpURI, -1),
    await currentCode(totpURI),
    await currentCode(totpURI, 1),
  ]);
  for (let n = 0; ; n += 1) {
    const candidate = String(n).padStart(6, '0');
    if (!taken.has(candidate)) return candidate;
  }
}

const twoFactorState = (userId: string) =>
  withAdminDb(async (db) => {
    const [account] = await db
      .select({ on: user.twoFactorEnabled })
      .from(user)
      .where(eq(user.id, userId));
    const [row] = await db
      .select({
        count: twoFactor.failedVerificationCount,
        lockedUntil: twoFactor.lockedUntil,
        backupCodes: twoFactor.backupCodes,
      })
      .from(twoFactor)
      .where(eq(twoFactor.userId, userId));
    return { on: account?.on === true, row: row ?? null };
  });

const trustRows = (userId: string) =>
  withAdminDb((db) =>
    db
      .select({ id: verification.id })
      .from(verification)
      .where(and(like(verification.identifier, 'trust-device-%'), eq(verification.value, userId))),
  );

const mailTo = (address: string, since: number) =>
  sentEmails.slice(since).filter((m) => m.to === address);

/** Uses up every backup code but the last on the live session (switch off), and returns the last. */
async function spendAllButLast(account: TwoFactorUser): Promise<string> {
  const codes = [...account.backupCodes];
  const last = codes.pop();
  if (!last) throw new Error('no backup codes');
  for (const code of codes) {
    const r = await postJson(
      '/api/auth/two-factor/verify-backup-code',
      account.cookie,
      { code },
      {
        flags: OFF,
      },
    );
    expect(r.status).toBe(200);
  }
  return last;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TWO_FACTOR_STEP_UP on', () => {
  it('refuses turning two-factor off and new backup codes with the password alone', async () => {
    const account = await withTwoFactor('stepup-password-only');
    const before = await twoFactorState(account.userId);
    const mails = sentEmails.length;
    for (const path of [DISABLE, NEW_CODES]) {
      const r = await postJson(path, account.cookie, { password: PASSWORD });
      const text = await r.clone().text();
      expect({ path, status: r.status }).toEqual({ path, status: 403 });
      expect(await errorCode(r)).toBe(TWO_FACTOR_CODE_REQUIRED);
      expect(text).not.toMatch(/backupCodes/);
    }
    const after = await twoFactorState(account.userId);
    expect(after.on).toBe(true);
    expect(after.row?.backupCodes).toBe(before.row?.backupCodes);
    expect(mailTo(account.email, mails)).toHaveLength(0);
  });

  it('opens one change with a current authenticator code, then turns two-factor off', async () => {
    const account = await withTwoFactor('stepup-totp');
    const mails = sentEmails.length;
    const code = await currentCode(account.totpURI, 1);
    const token = await door(account.cookie, 'disable', code);

    // The same authenticator code does not open a second door while it is still valid.
    const again = await stepUp(account.cookie, { action: 'disable', code });
    expect(again.status).toBe(400);
    expect(((await again.json()) as Answer<never>).error).toEqual({
      code: 'invalid_two_factor_code',
      message: CODE_REUSED,
    });

    const off = await withDoor(DISABLE, account.cookie, token);
    expect(off.status).toBe(200);
    const state = await twoFactorState(account.userId);
    expect(state.on).toBe(false);
    expect(state.row).toBeNull();
    const notices = mailTo(account.email, mails);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.subject).toMatch(/turned off/);
  });

  it('uses a backup code up at the step-up, and makes new codes with it', async () => {
    const account = await withTwoFactor('stepup-backup');
    const [backup, other] = account.backupCodes;
    if (!backup || !other) throw new Error('no backup codes');
    const mails = sentEmails.length;

    await door(account.cookie, 'disable', backup);
    const spent = await stepUp(account.cookie, { action: 'generate-backup-codes', code: backup });
    expect(spent.status).toBe(400);
    expect(((await spent.json()) as Answer<never>).error?.message).toBe(CODE_NOT_RIGHT);

    const token = await door(account.cookie, 'generate-backup-codes', other);
    const fresh = await withDoor(NEW_CODES, account.cookie, token);
    expect(fresh.status).toBe(200);
    const { backupCodes } = (await fresh.json()) as { backupCodes: string[] };
    expect(backupCodes).toHaveLength(10);
    expect(backupCodes).not.toContain(other);
    const notices = mailTo(account.email, mails);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.subject).toMatch(/backup codes/i);
  });

  it('binds the door to its action, its session, its token, one use and five minutes', async () => {
    const account = await withTwoFactor('stepup-binding');
    const [c0, c1] = account.backupCodes;
    if (!c0 || !c1) throw new Error('no backup codes');
    // Another session of the same person, signed in with a code.
    const other = await signInWith(
      account.email,
      '/api/auth/two-factor/verify-totp',
      await currentCode(account.totpURI),
    );

    // An expired door.
    const stale = await door(account.cookie, 'disable', c1);
    await withAdminDb((db) =>
      db
        .update(verification)
        .set({ expiresAt: sql`now() - interval '1 minute'` })
        .where(
          and(
            like(verification.identifier, '2fa-step-up:disable:%'),
            like(verification.value, `${account.userId}:%`),
          ),
        ),
    );
    const late = await withDoor(DISABLE, account.cookie, stale);
    expect(late.status).toBe(403);
    expect(await errorCode(late)).toBe(TWO_FACTOR_CODE_REQUIRED);

    const token = await door(account.cookie, 'generate-backup-codes', c0);
    const forged = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    const refusals: Array<[string, Promise<Response>]> = [
      ['another action', withDoor(DISABLE, account.cookie, token)],
      ['another session', withDoor(NEW_CODES, other.cookie, token)],
      ['another token', withDoor(NEW_CODES, account.cookie, forged)],
      ['no token', postJson(NEW_CODES, account.cookie, { password: PASSWORD })],
    ];
    for (const [label, pending] of refusals) {
      const r = await pending;
      expect({ label, status: r.status }).toEqual({ label, status: 403 });
      expect(await errorCode(r), label).toBe(TWO_FACTOR_CODE_REQUIRED);
    }
    // None of those used the door up.
    const first = await withDoor(NEW_CODES, account.cookie, token);
    expect(first.status).toBe(200);
    const second = await withDoor(NEW_CODES, account.cookie, token);
    expect(second.status).toBe(403);
    expect(await errorCode(second)).toBe(TWO_FACTOR_CODE_REQUIRED);
    expect((await twoFactorState(account.userId)).on).toBe(true);
  });

  it('refuses the code that signed in, without counting it', async () => {
    const account = await withTwoFactor('stepup-replay');
    const setup = await stepUp(account.cookie, { action: 'disable', code: account.setupCode });
    expect(setup.status).toBe(400);
    expect(((await setup.json()) as Answer<never>).error?.message).toBe(CODE_REUSED);

    const code = await currentCode(account.totpURI, 1);
    const signedIn = await signInWith(account.email, '/api/auth/two-factor/verify-totp', code);
    const replay = await stepUp(signedIn.cookie, { action: 'disable', code });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as Answer<never>).error).toEqual({
      code: 'invalid_two_factor_code',
      message: CODE_REUSED,
    });
    expect((await twoFactorState(account.userId)).row?.count).toBe(0);
  });

  it('checks the password first: a wrong one spends no code and counts nothing', async () => {
    const account = await withTwoFactor('stepup-password-first');
    const [backup] = account.backupCodes;
    if (!backup) throw new Error('no backup codes');
    const wrong = await stepUp(account.cookie, {
      action: 'disable',
      password: 'not-the-password-12',
      code: backup,
    });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as Answer<never>).error?.code).toBe('invalid_password');
    const tooLong = await stepUp(account.cookie, {
      action: 'disable',
      password: 'x'.repeat(1000),
      code: backup,
    });
    expect(tooLong.status).toBe(400);
    expect((await twoFactorState(account.userId)).row?.count).toBe(0);
    // The backup code is still there to use.
    await door(account.cookie, 'disable', backup);
  });

  it('asks for a code when none is sent, and counts nothing', async () => {
    const account = await withTwoFactor('stepup-missing');
    for (const action of ['disable', 'generate-backup-codes', 'admin-reset']) {
      const r = await stepUp(account.cookie, { action });
      expect(r.status, action).toBe(400);
      expect(((await r.json()) as Answer<never>).error).toEqual({
        code: 'invalid_two_factor_code',
        message: CODE_NEEDED,
      });
    }
    expect((await twoFactorState(account.userId)).row?.count).toBe(0);
  });

  it('counts wrong codes together with sign-in, and locks them for 15 minutes', async () => {
    const account = await withTwoFactor('stepup-lock');
    const bad = await wrongCode(account.totpURI);
    const atSignIn = await postJson(
      '/api/auth/two-factor/verify-totp',
      await passwordStep(account.email),
      {
        code: bad,
      },
    );
    expect(atSignIn.status).toBe(401);
    const atStepUp = await stepUp(account.cookie, { action: 'disable', code: bad });
    expect(atStepUp.status).toBe(400);
    expect(((await atStepUp.json()) as Answer<never>).error?.message).toBe(CODE_NOT_RIGHT);
    expect((await twoFactorState(account.userId)).row?.count).toBe(2);

    await withAdminDb((db) =>
      db
        .update(twoFactor)
        .set({ failedVerificationCount: TWO_FACTOR_MAX_FAILED_CODES - 1 })
        .where(eq(twoFactor.userId, account.userId)),
    );
    const tenth = await stepUp(account.cookie, { action: 'disable', code: bad });
    expect(tenth.status).toBe(400);
    const locked = await stepUp(account.cookie, {
      action: 'disable',
      code: account.backupCodes[0] ?? '',
    });
    expect(locked.status).toBe(429);
    expect(locked.headers.get('Retry-After')).toBe(String(TWO_FACTOR_LOCK_SECONDS));
    expect(((await locked.json()) as Answer<never>).error).toEqual({
      code: 'rate_limited',
      message: 'Too many wrong codes. Wait 15 minutes and try again.',
    });
    expect((await twoFactorState(account.userId)).row?.lockedUntil).not.toBeNull();
  });

  it('lets someone who signed in with their last backup code make new ones without a code', async () => {
    const account = await withTwoFactor('stepup-zero');
    const last = await spendAllButLast(account);
    const fresh = await signInWith(account.email, '/api/auth/two-factor/verify-backup-code', last);

    // Only for new codes, and only on that session.
    const disable = await stepUp(fresh.cookie, { action: 'disable' });
    expect(disable.status).toBe(400);
    expect(((await disable.json()) as Answer<never>).error?.message).toBe(CODE_NEEDED);
    const older = await stepUp(account.cookie, { action: 'generate-backup-codes' });
    expect(older.status).toBe(400);

    const r = await stepUp(fresh.cookie, { action: 'generate-backup-codes' });
    const body = (await r.json()) as Answer<{ token: string }>;
    expect(r.status).toBe(200);
    const token = body.data?.token ?? '';
    const codes = await withDoor(NEW_CODES, fresh.cookie, token);
    expect(codes.status).toBe(200);
    expect(((await codes.json()) as { backupCodes: string[] }).backupCodes).toHaveLength(10);

    // With codes again, the rule no longer applies.
    const again = await stepUp(fresh.cookie, { action: 'generate-backup-codes' });
    expect(again.status).toBe(400);
  });

  it('never opens the zero-codes door late, or for a code list it cannot read', async () => {
    const account = await withTwoFactor('stepup-zero-closed');
    const last = await spendAllButLast(account);
    const fresh = await signInWith(account.email, '/api/auth/two-factor/verify-backup-code', last);
    const marker = like(verification.identifier, '2fa-backup-sign-in:%');

    await withAdminDb((db) =>
      db
        .update(verification)
        .set({ expiresAt: sql`now() - interval '1 minute'` })
        .where(and(marker, eq(verification.value, account.userId))),
    );
    const late = await stepUp(fresh.cookie, { action: 'generate-backup-codes' });
    expect(late.status).toBe(400);

    await withAdminDb((db) =>
      db
        .update(verification)
        .set({ expiresAt: sql`now() + interval '10 minutes'` })
        .where(and(marker, eq(verification.value, account.userId))),
    );
    await withAdminDb((db) =>
      db
        .update(twoFactor)
        .set({ backupCodes: 'not-a-readable-list' })
        .where(eq(twoFactor.userId, account.userId)),
    );
    const unreadable = await stepUp(fresh.cookie, { action: 'generate-backup-codes' });
    expect(unreadable.status).toBe(400);
    expect(((await unreadable.json()) as Answer<never>).error?.message).toBe(CODE_NEEDED);
  });

  it('removes every trusted device of the person when two-factor is turned off', async () => {
    const account = await withTwoFactor('stepup-trust');
    const someoneElse = await withTwoFactor('stepup-trust-other');
    await signInWith(
      account.email,
      '/api/auth/two-factor/verify-totp',
      await currentCode(account.totpURI),
      { trustDevice: true },
    );
    await withAdminDb((db) =>
      db.insert(verification).values([
        {
          id: crypto.randomUUID(),
          identifier: `trust-device-${crypto.randomUUID()}`,
          value: account.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        {
          id: crypto.randomUUID(),
          identifier: `trust-device-${crypto.randomUUID()}`,
          value: someoneElse.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ]),
    );
    expect((await trustRows(account.userId)).length).toBeGreaterThanOrEqual(2);

    const token = await door(account.cookie, 'disable', account.backupCodes[0] ?? '');
    const off = await withDoor(DISABLE, account.cookie, token);
    expect(off.status).toBe(200);
    expect(await trustRows(account.userId)).toHaveLength(0);
    expect(await trustRows(someoneElse.userId)).toHaveLength(1);
  });

  it('answers 404 to the secret, and to other spellings of the gated paths', async () => {
    const account = await withTwoFactor('stepup-paths');
    for (const path of [
      '/api/auth/two-factor/get-totp-uri',
      '/api/auth/two-factor//disable',
      '/api/auth/two-factor/disable/',
      '/api/auth/Two-Factor/disable',
      '/api/auth/two-factor/DISABLE',
      '/api/auth/two-factor/generate-backup-codes/',
    ]) {
      const r = await postJson(path, account.cookie, { password: PASSWORD });
      expect({ path, status: r.status }).toEqual({ path, status: 404 });
    }
    expect((await twoFactorState(account.userId)).on).toBe(true);
  });

  it('refuses code checks on a signed-in session with only this switch on', async () => {
    const account = await withTwoFactor('stepup-oracle');
    const r = await postJson('/api/auth/two-factor/verify-totp', account.cookie, {
      code: await currentCode(account.totpURI, 1),
    });
    expect(r.status).toBe(403);
    expect(await errorCode(r)).toBe(TWO_FACTOR_ALREADY_ON);
  });

  it('asks a session from before two-factor to sign in again, before any code', async () => {
    const email = uniqueEmail('stepup-old-session');
    const earlier = await signUp(email);
    const otherDevice = await signIn(email);
    const userId = await userIdOf(earlier);
    await withAdminDb((db) =>
      db.update(user).set({ emailVerified: true }).where(eq(user.id, userId)),
    );
    const enable = await postJson('/api/auth/two-factor/enable', otherDevice, {
      password: PASSWORD,
    });
    const { totpURI, backupCodes } = (await enable.json()) as {
      totpURI: string;
      backupCodes: string[];
    };
    const verify = await postJson('/api/auth/two-factor/verify-totp', otherDevice, {
      code: await currentCode(totpURI),
    });
    expect(verify.status).toBe(200);

    const r = await stepUp(earlier, { action: 'disable', code: backupCodes[0] ?? '' });
    expect(r.status).toBe(403);
    expect(((await r.json()) as Answer<never>).error?.code).toBe('reauth_required');
    const change = await postJson(DISABLE, earlier, { password: PASSWORD });
    expect(change.status).toBe(403);
    expect(await errorCode(change)).toBe(TWO_FACTOR_SIGN_IN_REQUIRED);
    expect((await twoFactorState(userId)).row?.count).toBe(0);
  });

  it('leaves accounts without two-factor alone', async () => {
    const cookie = await signUp(uniqueEmail('stepup-none'));
    const r = await stepUp(cookie, { action: 'disable', code: '123456' });
    expect(r.status).toBe(409);
    expect(((await r.json()) as Answer<never>).error?.code).toBe('invalid_state');
    const codes = await postJson(NEW_CODES, cookie, { password: PASSWORD });
    expect(await errorCode(codes)).not.toBe(TWO_FACTOR_CODE_REQUIRED);
    const off = await postJson(DISABLE, cookie, { password: PASSWORD });
    expect(off.status).toBe(200);
  });

  it('with account deletion asking for codes too, turning two-factor off first is no way around it', async () => {
    const account = await withTwoFactor('stepup-delete');
    const both: Flags = { stepUp: 'on', deleteCode: 'on' };
    const off = await postJson(DISABLE, account.cookie, { password: PASSWORD }, { flags: both });
    expect(off.status).toBe(403);
    expect(await errorCode(off)).toBe(TWO_FACTOR_CODE_REQUIRED);
    const del = await send(
      '/api/v1/me',
      {
        method: 'DELETE',
        headers: {
          cookie: account.cookie,
          'content-type': 'application/json',
          'x-knoqra-delete-code': '1',
        },
        body: JSON.stringify({ password: PASSWORD }),
      },
      both,
    );
    expect(del.status).toBe(400);
    expect(((await del.json()) as Answer<never>).error?.code).toBe('invalid_two_factor_code');
    expect((await twoFactorState(account.userId)).on).toBe(true);
  });
});

const CONFIRM_PASSKEY = '/api/auth/passkey/confirm-password';

/** The cookies a Better Auth answer sets, as one cookie header. */
function setCookies(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0] ?? '')
    .filter((c) => !c.endsWith('='))
    .join('; ');
}

/** Types the password again to add a passkey, with a door's token when one is given. */
function confirmPasskey(cookie: string, token?: string, flags: Flags = ON): Promise<Response> {
  return postJson(
    CONFIRM_PASSKEY,
    cookie,
    { password: PASSWORD },
    { flags, headers: token ? { [STEP_UP_HEADER]: token } : {} },
  );
}

/** The device's part of adding a passkey, once the password went through: options, then save. */
async function registerDevice(
  cookie: string,
  flags: Flags = ON,
  choices: CeremonyChoices = {},
): Promise<Response> {
  const options = await send(
    '/api/auth/passkey/generate-register-options',
    { headers: { cookie } },
    flags,
  );
  expect(options.status).toBe(200);
  const device = await SoftPasskey.create();
  const answer = await device.register((await options.json()) as PasskeyOptions, choices);
  return postJson(
    '/api/auth/passkey/verify-registration',
    mergeCookies(cookie, setCookies(options)),
    { response: answer, name: 'Step-up laptop' },
    { flags },
  );
}

/** The registration options call, from a client holding these cookies. */
const registerOptions = (cookie: string) =>
  send('/api/auth/passkey/generate-register-options', { headers: { cookie } }, ON);

const passkeyCount = (userId: string) =>
  withAdminDb(async (db) => {
    const rows = await db
      .select({ id: passkey.id })
      .from(passkey)
      .where(eq(passkey.userId, userId));
    return rows.length;
  });

describe('TWO_FACTOR_STEP_UP on: adding a passkey', () => {
  it('refuses the password alone, adds the passkey with an add-passkey door, and emails the account', async () => {
    const account = await withTwoFactor('stepup-passkey');
    const [backup] = account.backupCodes;
    if (!backup) throw new Error('no backup codes');
    const mails = sentEmails.length;

    const alone = await confirmPasskey(account.cookie);
    expect(alone.status).toBe(403);
    expect(await errorCode(alone)).toBe(TWO_FACTOR_CODE_REQUIRED);
    // Refused before the password door opened: the device is never asked to make a key.
    const early = await send(
      '/api/auth/passkey/generate-register-options',
      { headers: { cookie: account.cookie } },
      ON,
    );
    expect(early.status).toBe(403);
    expect(await errorCode(early)).toBe('PASSKEY_CONFIRMATION_REQUIRED');

    const token = await door(account.cookie, 'add-passkey', backup);
    const confirmed = await confirmPasskey(account.cookie, token);
    expect(confirmed.status).toBe(200);
    // Nothing is mailed until a passkey is saved.
    expect(mailTo(account.email, mails)).toHaveLength(0);
    const browser = mergeCookies(account.cookie, setCookies(confirmed));
    expect((await registerDevice(browser)).status).toBe(200);
    expect(await passkeyCount(account.userId)).toBe(1);
    const notices = mailTo(account.email, mails);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.subject).toMatch(/passkey was added/);

    // The door opened that one passkey: the next one needs a new code.
    const next = await confirmPasskey(account.cookie, token);
    expect(next.status).toBe(403);
    expect(await errorCode(next)).toBe(TWO_FACTOR_CODE_REQUIRED);
  });

  it('opens only with a door for adding a passkey, on this session', async () => {
    const account = await withTwoFactor('stepup-passkey-binding');
    const [c0, c1, c2] = account.backupCodes;
    if (!c0 || !c1 || !c2) throw new Error('no backup codes');
    const other = await signInWith(account.email, '/api/auth/two-factor/verify-backup-code', c0);

    // A door for another change.
    const disableDoor = await door(account.cookie, 'disable', c1);
    const wrongAction = await confirmPasskey(account.cookie, disableDoor);
    expect(wrongAction.status).toBe(403);
    expect(await errorCode(wrongAction)).toBe(TWO_FACTOR_CODE_REQUIRED);

    // Another session's door, sent from this one.
    const theirs = await door(other.cookie, 'add-passkey', c2);
    const wrongSession = await confirmPasskey(account.cookie, theirs);
    expect(wrongSession.status).toBe(403);
    expect(await errorCode(wrongSession)).toBe(TWO_FACTOR_CODE_REQUIRED);
    // Still unused, so it opens its own session's passkey.
    expect((await confirmPasskey(other.cookie, theirs)).status).toBe(200);

    // A token of the right shape that no door holds.
    const forged = await confirmPasskey(account.cookie, 'A'.repeat(43));
    expect(forged.status).toBe(403);
    // None of the refused tries opened the password door on this session.
    const options = await registerOptions(account.cookie);
    expect(options.status).toBe(403);
    expect(await errorCode(options)).toBe('PASSKEY_CONFIRMATION_REQUIRED');
  });

  it('keeps the door it opens for the browser that typed the code', async () => {
    const account = await withTwoFactor('stepup-passkey-browser');
    const [backup] = account.backupCodes;
    if (!backup) throw new Error('no backup codes');
    const confirmed = await confirmPasskey(
      account.cookie,
      await door(account.cookie, 'add-passkey', backup),
    );
    expect(confirmed.status).toBe(200);
    const browser = mergeCookies(account.cookie, setCookies(confirmed));
    expect(browser).toMatch(/passkey_add=/);

    // A copy of the session cookie alone, as a thief would hold it, cannot use that door.
    const copy = await registerOptions(account.cookie);
    expect(copy.status).toBe(403);
    expect(await errorCode(copy)).toBe('PASSKEY_CONFIRMATION_REQUIRED');
    // Nor can it spend the door by trying to save a passkey through it.
    const options = await registerOptions(browser);
    expect(options.status).toBe(200);
    const device = await SoftPasskey.create();
    const answer = await device.register((await options.json()) as PasskeyOptions);
    const stolen = await postJson(
      '/api/auth/passkey/verify-registration',
      // The session cookie and even a challenge, but not the browser's door cookie.
      mergeCookies(account.cookie, setCookies(options)),
      { response: answer, name: 'Thief laptop' },
      { flags: ON },
    );
    expect(stolen.status).toBe(403);
    expect(await passkeyCount(account.userId)).toBe(0);
    // A cookie value the server never signed does not pass either.
    const forgedCookie = browser.replace(/passkey_add=[^;]*/, 'passkey_add=forged.value');
    expect((await registerOptions(forgedCookie)).status).toBe(403);

    // The browser that typed the code still adds its passkey.
    expect((await registerDevice(browser)).status).toBe(200);
    expect(await passkeyCount(account.userId)).toBe(1);
  });

  it('mails nothing when the device answer is refused', async () => {
    const account = await withTwoFactor('stepup-passkey-refused');
    const [backup] = account.backupCodes;
    if (!backup) throw new Error('no backup codes');
    const mails = sentEmails.length;
    const confirmed = await confirmPasskey(
      account.cookie,
      await door(account.cookie, 'add-passkey', backup),
    );
    const browser = mergeCookies(account.cookie, setCookies(confirmed));
    const refused = await registerDevice(browser, ON, { origin: 'https://evil.example' });
    expect(refused.status).toBe(400);
    expect(await passkeyCount(account.userId)).toBe(0);
    expect(mailTo(account.email, mails)).toHaveLength(0);
  });

  it('tells a session signed in over a day ago to sign in again before asking for a code', async () => {
    const account = await withTwoFactor('stepup-passkey-stale');
    await withAdminDb((db) =>
      db
        .update(session)
        .set({ createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) })
        .where(eq(session.userId, account.userId)),
    );
    const stale = await confirmPasskey(account.cookie);
    expect(stale.status).toBe(403);
    expect(await errorCode(stale)).toBe('SESSION_NOT_FRESH');
  });

  it('measures the margin against Better Auth freshAge, and never refuses every session', () => {
    const now = Date.parse('2026-12-22T12:00:00Z');
    const ago = (seconds: number) => new Date(now - seconds * 1000);
    expect(passkeyTooLate(ago(86_400 - 601), 86_400, 600, now)).toBe(false);
    expect(passkeyTooLate(ago(86_400 - 600), 86_400, 600, now)).toBe(true);
    expect(passkeyTooLate(ago(10 * 86_400), 0, 600, now)).toBe(false);
    // A short freshAge caps the margin at half of it.
    expect(passkeyTooLate(ago(149), 300, 600, now)).toBe(false);
    expect(passkeyTooLate(ago(150), 300, 600, now)).toBe(true);
  });

  it('refuses a code step with too little of the day left, and spends no code on it', async () => {
    const account = await withTwoFactor('stepup-passkey-margin');
    const [backup] = account.backupCodes;
    if (!backup) throw new Error('no backup codes');
    const signedInAgo = (seconds: number) =>
      withAdminDb((db) =>
        db
          .update(session)
          .set({ createdAt: new Date(Date.now() - seconds * 1000) })
          .where(eq(session.userId, account.userId)),
      );
    const day = 24 * 60 * 60;
    // 12 minutes before Better Auth calls the session not fresh: time for a code and a door.
    await signedInAgo(day - 12 * 60);
    const roomy = await confirmPasskey(account.cookie);
    expect(await errorCode(roomy)).toBe(TWO_FACTOR_CODE_REQUIRED);
    // 10 minutes: not enough once the minute for the requests is counted.
    const tenLeft = day - 10 * 60;
    await signedInAgo(tenLeft);
    const asked = await confirmPasskey(account.cookie);
    expect(asked.status).toBe(403);
    expect(await errorCode(asked)).toBe('SESSION_NOT_FRESH');
    const refused = await stepUp(account.cookie, { action: 'add-passkey', code: backup });
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe('session_not_fresh');

    // The backup code was not spent: on a fresh sign-in it opens a door.
    await signedInAgo(60);
    const token = await door(account.cookie, 'add-passkey', backup);
    // With a token in hand the code is spent: only a session Better Auth would refuse is refused,
    // and the token is left unused.
    await signedInAgo(day + 60);
    const late = await confirmPasskey(account.cookie, token);
    expect(late.status).toBe(403);
    expect(await errorCode(late)).toBe('SESSION_NOT_FRESH');
    await signedInAgo(day - 4 * 60);
    const confirmed = await confirmPasskey(account.cookie, token);
    expect(confirmed.status).toBe(200);
    expect((await registerDevice(mergeCookies(account.cookie, setCookies(confirmed)))).status).toBe(
      200,
    );
    expect(await passkeyCount(account.userId)).toBe(1);
  });

  it('leaves accounts without two-factor alone: the password is enough and no notice goes out', async () => {
    const email = uniqueEmail('stepup-passkey-none');
    const cookie = await signUp(email);
    const mails = sentEmails.length;
    expect((await confirmPasskey(cookie)).status).toBe(200);
    expect((await registerDevice(cookie)).status).toBe(200);
    expect(mailTo(email, mails)).toHaveLength(0);
  });
});

describe('TWO_FACTOR_STEP_UP off', () => {
  it('makes new codes and turns two-factor off with the password alone, as before', async () => {
    const account = await withTwoFactor('stepup-off');
    const mails = sentEmails.length;
    const codes = await postJson(NEW_CODES, account.cookie, { password: PASSWORD }, { flags: OFF });
    expect(codes.status).toBe(200);
    // A signed-in session may still check codes, as before.
    const check = await postJson(
      '/api/auth/two-factor/verify-totp',
      account.cookie,
      { code: await currentCode(account.totpURI) },
      { flags: OFF },
    );
    expect(check.status).toBe(200);
    const off = await postJson(DISABLE, account.cookie, { password: PASSWORD }, { flags: OFF });
    expect(off.status).toBe(200);
    expect((await twoFactorState(account.userId)).on).toBe(false);
    expect(mailTo(account.email, mails)).toHaveLength(0);
  });

  it('adds a passkey with the password alone, as before, and sends no notice', async () => {
    const account = await withTwoFactor('stepup-off-passkey');
    const mails = sentEmails.length;
    expect((await confirmPasskey(account.cookie, undefined, OFF)).status).toBe(200);
    expect((await registerDevice(account.cookie, OFF)).status).toBe(200);
    expect(await passkeyCount(account.userId)).toBe(1);
    expect(mailTo(account.email, mails)).toHaveLength(0);
    const r = await stepUp(account.cookie, { action: 'add-passkey', code: '123456' }, OFF);
    expect(r.status).toBe(409);
    expect(((await r.json()) as Answer<never>).error?.code).toBe('invalid_state');
  });

  it('steps up only for the admin reset, before the password or any code is checked', async () => {
    const account = await withTwoFactor('stepup-off-door');
    for (const action of ['disable', 'generate-backup-codes']) {
      const r = await postJson(
        STEP_UP,
        account.cookie,
        { action, password: 'not-the-password-12', code: account.backupCodes[0] },
        { flags: OFF },
      );
      expect(r.status).toBe(409);
      expect(((await r.json()) as Answer<never>).error?.code).toBe('invalid_state');
    }
    // The backup code sent along was not spent: it still signs in a code check.
    const check = await postJson(
      '/api/auth/two-factor/verify-backup-code',
      account.cookie,
      { code: account.backupCodes[0] },
      { flags: OFF },
    );
    expect(check.status).toBe(200);
  });

  it('is read in any case and with spaces, and a value it does not know is logged', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(twoFactorStepUpOn({ TWO_FACTOR_STEP_UP: 'on' })).toBe(true);
    expect(twoFactorStepUpOn({ TWO_FACTOR_STEP_UP: ' ON ' })).toBe(true);
    expect(twoFactorStepUpOn({})).toBe(false);
    expect(twoFactorStepUpOn({ TWO_FACTOR_STEP_UP: '' })).toBe(false);
    expect(twoFactorStepUpOn({ TWO_FACTOR_STEP_UP: ' Off' })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(twoFactorStepUpOn({ TWO_FACTOR_STEP_UP: 'true' })).toBe(false);
    expect(warn).toHaveBeenCalledWith('auth.two_factor_step_up_flag_invalid', { length: 4 });
  });
});

describe('The step-up bookkeeping rows', () => {
  it("are swept when expired, each time a new one is written, and only the user's own", async () => {
    const userId = `sweep-${crypto.randomUUID()}`;
    const other = `sweep-${crypto.randomUUID()}`;
    const start = new Date(Date.now() - 60 * 60 * 1000);
    const later = new Date(start.getTime() + 16 * 60 * 1000);
    const rowsOf = (db: Parameters<Parameters<typeof withAdminDb>[0]>[0], id: string) =>
      db
        .select({ identifier: verification.identifier })
        .from(verification)
        .where(sql`${verification.value} = ${id} or ${verification.value} like ${`${id}:%`}`);
    await withAdminDb(async (db) => {
      for (const id of [userId, other]) {
        await rememberTotpCode(db, id, '123456', start);
        await rememberBackupSignIn(db, `session-${crypto.randomUUID()}`, id, start);
        await openStepUp(db, { action: 'disable', sessionId: `s-${id}`, userId: id }, start);
      }
      expect(await rowsOf(db, userId)).toHaveLength(3);
      // 16 minutes on, all three have expired; writing a new one sweeps them.
      await rememberTotpCode(db, userId, '654321', later);
      const left = await rowsOf(db, userId);
      expect(left).toHaveLength(1);
      expect(left[0]?.identifier.startsWith(`2fa-totp-used:${userId}:`)).toBe(true);
      // Another user's expired rows wait for their own next write.
      expect(await rowsOf(db, other)).toHaveLength(3);
      await db
        .delete(verification)
        .where(
          sql`${verification.value} in (${userId}, ${other}) or ${verification.value} like ${`${other}:%`}`,
        );
    });
  });
});
