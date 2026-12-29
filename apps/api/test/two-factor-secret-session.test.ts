import { user } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { TWO_FACTOR_SIGN_IN_REQUIRED } from '../src/auth/auth';
import { api, BASE, get, PASSWORD, signIn, signUp, uniqueEmail, withAdminDb } from './helpers';
import { currentCode } from './totp-helpers';

/**
 * With two-factor on, fresh backup codes and turning two-factor off need a session whose sign-in
 * passed two-factor. The password plus a session from before two-factor was turned on (an older
 * phone or browser, say) must never be a way to a two-factor sign-in. Reading the authenticator
 * secret back is blocked for everyone: the Desk shows it once, when two-factor is turned on.
 * (With TWO_FACTOR_STEP_UP on, both changes also need a code: two-factor-step-up.test.ts.)
 */

type Envelope = { code?: string; error?: { code?: string } | null };

function authPost(path: string, cookie: string, body: unknown): Promise<Response> {
  return api(path, {
    method: 'POST',
    headers: { cookie, origin: BASE, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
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

async function errorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as Envelope;
  return body.code ?? body.error?.code ?? undefined;
}

/** Turns two-factor on from `cookie` as Settings, Security does. Returns the new session cookie. */
async function turnOnTwoFactor(cookie: string): Promise<{ totpURI: string; cookie: string }> {
  const userId = await userIdOf(cookie);
  await withAdminDb((db) =>
    db.update(user).set({ emailVerified: true }).where(eq(user.id, userId)),
  );
  const enable = await authPost('/api/auth/two-factor/enable', cookie, { password: PASSWORD });
  expect(enable.status).toBe(200);
  const { totpURI } = (await enable.json()) as { totpURI: string };
  const verify = await authPost('/api/auth/two-factor/verify-totp', cookie, {
    code: await currentCode(totpURI),
  });
  expect(verify.status).toBe(200);
  const rotated = cookieNamed(verify, 'session_token');
  expect(rotated).not.toBe('');
  return { totpURI, cookie: rotated };
}

const GUARDED = [
  '/api/auth/two-factor/generate-backup-codes',
  '/api/auth/two-factor/disable',
] as const;

describe('two-factor secret and backup codes need a two-factor session', () => {
  it('refuses a session from before two-factor was turned on, even with the password', async () => {
    const email = uniqueEmail('2fa-secret-old');
    const earlier = await signUp(email);
    const userId = await userIdOf(earlier);
    const otherDevice = await signIn(email);
    await turnOnTwoFactor(otherDevice);

    // The earlier session still works for the rest of the app.
    expect((await get('/api/v1/me', earlier)).status).toBe(200);

    for (const path of GUARDED) {
      const r = await authPost(path, earlier, { password: PASSWORD });
      const text = await r.clone().text();
      expect({ path, status: r.status }).toEqual({ path, status: 403 });
      expect(await errorCode(r)).toBe(TWO_FACTOR_SIGN_IN_REQUIRED);
      expect(text).not.toMatch(/otpauth:|backupCodes/);
    }

    // Two-factor is still on: nothing was turned off by the refused request.
    const [row] = await withAdminDb((db) =>
      db.select({ on: user.twoFactorEnabled }).from(user).where(eq(user.id, userId)),
    );
    expect(row?.on).toBe(true);
  });

  it('lets the session that passed two-factor make new backup codes and turn it off', async () => {
    const email = uniqueEmail('2fa-secret-ok');
    const first = await signUp(email);
    const enabled = await turnOnTwoFactor(first);

    // The secret is never read back, not even by the session that passed two-factor.
    const uri = await authPost('/api/auth/two-factor/get-totp-uri', enabled.cookie, {
      password: PASSWORD,
    });
    expect(uri.status).toBe(404);
    expect(await uri.text()).not.toMatch(/otpauth:/);

    const codes = await authPost('/api/auth/two-factor/generate-backup-codes', enabled.cookie, {
      password: PASSWORD,
    });
    expect(codes.status).toBe(200);

    const off = await authPost('/api/auth/two-factor/disable', enabled.cookie, {
      password: PASSWORD,
    });
    expect(off.status).toBe(200);
  });

  it('leaves accounts without two-factor alone', async () => {
    const cookie = await signUp(uniqueEmail('2fa-secret-none'));
    const r = await authPost('/api/auth/two-factor/generate-backup-codes', cookie, {
      password: PASSWORD,
    });
    expect(r.status).not.toBe(403);
  });
});
