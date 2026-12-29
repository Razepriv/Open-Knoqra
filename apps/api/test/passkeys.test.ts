import { passkey, user } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { twoFactorVerifiedAtFor } from '../src/auth/auth';
import { passkeyRpId } from '../src/auth/passkeys';
import { api, get, PASSWORD, signIn, signUp, uniqueEmail, withAdminDb } from './helpers';
import {
  addPasskey,
  authGet,
  authPost,
  confirmPassword,
  errorCode,
  type PasskeyOptions,
  registrationOptions,
  SoftPasskey,
  sessionCookie,
  signInWithPasskey,
} from './passkey-helpers';
import { currentCode } from './totp-helpers';

/**
 * Passkeys (M9, Settings, Security): adding one needs the password typed again, and a sign-in that
 * passed two-factor when the account has it on. Every passkey must check the person (Face ID, a
 * fingerprint or the device PIN), so a passkey sign-in counts as a two-factor sign-in.
 */

interface SessionAnswer {
  session: { userId: string; twoFactorVerifiedAt?: string | null } | null;
  user: { id: string; email: string } | null;
}

async function currentSession(cookie: string): Promise<SessionAnswer | null> {
  const r = await authGet('/api/auth/get-session', cookie);
  expect(r.status).toBe(200);
  return (await r.json()) as SessionAnswer | null;
}

async function userIdOf(cookie: string): Promise<string> {
  const id = (await currentSession(cookie))?.user?.id;
  if (!id) throw new Error('not signed in');
  return id;
}

async function listPasskeys(cookie: string): Promise<{ id: string; name?: string | null }[]> {
  const r = await authGet('/api/auth/passkey/list-user-passkeys', cookie);
  expect(r.status).toBe(200);
  return (await r.json()) as { id: string; name?: string | null }[];
}

/** One cookie from a Set-Cookie list, as `name=value`, or an empty string. */
function cookieNamed(response: Response, part: string): string {
  return (
    response.headers
      .getSetCookie()
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.includes(part) && !c.endsWith('=')) ?? ''
  );
}

/**
 * Turns two-factor on from `cookie` as Settings, Security does (the address confirmed first, as the
 * link in the confirmation email would). Returns the authenticator address and the session cookie
 * Better Auth issues for this device once the first code is in.
 */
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

describe('passkeys: adding one', () => {
  it('needs the password typed again, once per passkey, and lists what was added', async () => {
    const cookie = await signUp(uniqueEmail('pk-add'));
    const device = await SoftPasskey.create();

    // Without the password the device is never even asked to make a key.
    const early = await registrationOptions(cookie);
    expect(early.response.status).toBe(403);
    expect(await errorCode(early.response)).toBe('PASSKEY_CONFIRMATION_REQUIRED');

    const wrong = await confirmPassword(cookie, 'not-the-password-at-all');
    expect(wrong.status).toBe(400);
    expect(await errorCode(wrong)).toBe('INVALID_PASSWORD');

    expect((await confirmPassword(cookie)).status).toBe(200);
    const started = await registrationOptions(cookie);
    expect(started.response.status).toBe(200);
    const options = started.options as PasskeyOptions;
    // A passkey the browser can offer without an email, that always checks the person.
    expect(options.authenticatorSelection).toMatchObject({
      residentKey: 'required',
      userVerification: 'required',
    });
    expect(options.rp?.id).toBe('localhost');

    const saved = await authPost('/api/auth/passkey/verify-registration', started.cookie, {
      response: await device.register(options),
      name: 'Work laptop',
    });
    expect(saved.status).toBe(200);
    expect(await listPasskeys(cookie)).toEqual([expect.objectContaining({ name: 'Work laptop' })]);

    // The typed password opened the door for that one passkey only.
    const again = await registrationOptions(cookie);
    expect(again.response.status).toBe(403);
    expect(await errorCode(again.response)).toBe('PASSKEY_CONFIRMATION_REQUIRED');
  });

  it('ties the typed password to the session that typed it', async () => {
    const email = uniqueEmail('pk-other-session');
    const first = await signUp(email);
    const second = await signIn(email);
    expect((await confirmPassword(first)).status).toBe(200);

    const fromOther = await registrationOptions(second);
    expect(fromOther.response.status).toBe(403);
    expect(await errorCode(fromOther.response)).toBe('PASSKEY_CONFIRMATION_REQUIRED');
  });

  it('needs a signed-in session for every step', async () => {
    expect((await confirmPassword('')).status).toBe(401);
    expect((await registrationOptions('')).response.status).toBe(401);
    expect((await authGet('/api/auth/passkey/list-user-passkeys')).status).toBe(401);
  });

  it('refuses a key that does not check the person (a tap with no Face ID or PIN)', async () => {
    const cookie = await signUp(uniqueEmail('pk-no-uv'));
    const device = await SoftPasskey.create();
    const saved = await addPasskey(cookie, device, { choices: { userVerified: false } });
    expect(saved.status).toBe(400);
    expect(await listPasskeys(cookie)).toEqual([]);
  });

  it('refuses a key made for another site or answered on another page', async () => {
    const cookie = await signUp(uniqueEmail('pk-rp'));
    const forOtherSite = await addPasskey(cookie, await SoftPasskey.create(), {
      choices: { rpId: 'evil.example' },
    });
    expect(forOtherSite.status).toBe(400);
    const fromOtherPage = await addPasskey(cookie, await SoftPasskey.create(), {
      choices: { origin: 'https://evil.example' },
    });
    expect(fromOtherPage.status).toBe(400);
    expect(await listPasskeys(cookie)).toEqual([]);
  });

  it('never signs in a second session while adding, and offers no rename', async () => {
    const cookie = await signUp(uniqueEmail('pk-create-session'));
    const device = await SoftPasskey.create();
    expect((await confirmPassword(cookie)).status).toBe(200);
    const started = await registrationOptions(cookie);
    const withSession = await authPost('/api/auth/passkey/verify-registration', started.cookie, {
      response: await device.register(started.options as PasskeyOptions),
      createSession: true,
    });
    expect(withSession.status).toBe(400);
    expect(sessionCookie(withSession)).toBe('');

    const rename = await authPost('/api/auth/passkey/update-passkey', cookie, {
      id: 'anything',
      name: 'x',
    });
    expect(rename.status).toBe(404);
  });

  it('checks the name like every other name: no control characters, not too long', async () => {
    const cookie = await signUp(uniqueEmail('pk-name'));
    const long = await addPasskey(cookie, await SoftPasskey.create(), { name: 'x'.repeat(121) });
    expect(long.status).toBe(400);
    const control = await addPasskey(cookie, await SoftPasskey.create(), { name: 'Mac\nBook' });
    expect(control.status).toBe(400);
    expect(await listPasskeys(cookie)).toEqual([]);
  });
});

describe('passkeys: signing in', () => {
  it('signs in with no email or password, as a two-factor sign-in', async () => {
    const email = uniqueEmail('pk-sign-in');
    const cookie = await signUp(email);
    const device = await SoftPasskey.create();
    expect((await addPasskey(cookie, device)).status).toBe(200);

    const signedIn = await signInWithPasskey(device);
    expect(signedIn.status).toBe(200);
    const fresh = sessionCookie(signedIn);
    expect(fresh).not.toBe('');
    const session = await currentSession(fresh);
    expect(session?.user?.email).toBe(email);
    expect(session?.session?.twoFactorVerifiedAt).toBeTruthy();
    expect((await get('/api/v1/me', fresh)).status).toBe(200);

    // A password sign-in of the same account (two-factor off) carries no such mark.
    const byPassword = await currentSession(await signIn(email));
    expect(byPassword?.session?.twoFactorVerifiedAt ?? null).toBeNull();
  });

  it('refuses an answer that did not check the person', async () => {
    const cookie = await signUp(uniqueEmail('pk-sign-in-no-uv'));
    const device = await SoftPasskey.create();
    expect((await addPasskey(cookie, device)).status).toBe(200);
    const refused = await signInWithPasskey(device, { userVerified: false });
    expect(refused.status).not.toBe(200);
    expect(sessionCookie(refused)).toBe('');
  });

  it('uses each challenge once', async () => {
    const cookie = await signUp(uniqueEmail('pk-replay'));
    const device = await SoftPasskey.create();
    expect((await addPasskey(cookie, device)).status).toBe(200);

    const start = await authGet('/api/auth/passkey/generate-authenticate-options');
    const challengeCookie = start.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const answer = await device.authenticate((await start.json()) as PasskeyOptions);
    const first = await authPost('/api/auth/passkey/verify-authentication', challengeCookie, {
      response: answer,
    });
    expect(first.status).toBe(200);
    const replay = await authPost('/api/auth/passkey/verify-authentication', challengeCookie, {
      response: answer,
    });
    expect(replay.status).toBe(400);
    expect(sessionCookie(replay)).toBe('');
  });

  it('refuses a passkey the server does not know', async () => {
    const stranger = await SoftPasskey.create();
    const refused = await signInWithPasskey(stranger);
    expect(refused.status).toBe(401);
    expect(sessionCookie(refused)).toBe('');
  });
});

describe('passkeys and two-factor', () => {
  it('adds a passkey only from a sign-in that passed two-factor, then skips the code step', async () => {
    const email = uniqueEmail('pk-2fa');
    const earlier = await signUp(email);
    const enabled = await turnOnTwoFactor(await signIn(email));

    // The session from before two-factor was on never entered a code: no passkey from it, even
    // with the password.
    const refused = await confirmPassword(earlier);
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe('PASSKEY_TWO_FACTOR_REQUIRED');
    const noOptions = await registrationOptions(earlier);
    expect(noOptions.response.status).toBe(403);
    expect(await errorCode(noOptions.response)).toBe('PASSKEY_TWO_FACTOR_REQUIRED');

    // The device that entered the code may.
    const device = await SoftPasskey.create();
    expect((await addPasskey(enabled.cookie, device)).status).toBe(200);

    // The passkey replaces both the password and the code.
    const signedIn = await signInWithPasskey(device);
    expect(signedIn.status).toBe(200);
    expect(await signedIn.clone().json()).not.toHaveProperty('twoFactorRedirect');
    const session = await currentSession(sessionCookie(signedIn));
    expect(session?.user?.email).toBe(email);
    expect(session?.session?.twoFactorVerifiedAt).toBeTruthy();
  });

  it('marks only the paths that checked a second factor', () => {
    const now = new Date('2026-12-01T10:00:00Z');
    expect(twoFactorVerifiedAtFor('/passkey/verify-authentication', now)).toBe(now);
    expect(twoFactorVerifiedAtFor('/passkey/verify-registration', now)).toBeNull();
    expect(twoFactorVerifiedAtFor('/passkey/confirm-password', now)).toBeNull();
  });
});

describe('passkeys: listing and removing', () => {
  it('shows and removes only your own passkeys', async () => {
    const owner = await signUp(uniqueEmail('pk-owner'));
    const other = await signUp(uniqueEmail('pk-other'));
    const device = await SoftPasskey.create();
    expect((await addPasskey(owner, device)).status).toBe(200);
    const [mine] = await listPasskeys(owner);
    expect(mine).toBeDefined();
    const id = mine?.id as string;

    expect(await listPasskeys(other)).toEqual([]);
    const stolen = await authPost('/api/auth/passkey/delete-passkey', other, { id });
    expect(stolen.status).not.toBe(200);
    expect(await listPasskeys(owner)).toHaveLength(1);

    const removed = await authPost('/api/auth/passkey/delete-passkey', owner, { id });
    expect(removed.status).toBe(200);
    expect(await listPasskeys(owner)).toEqual([]);
    const after = await signInWithPasskey(device);
    expect(after.status).toBe(401);
  });

  it('goes with the account when the account is deleted', async () => {
    const cookie = await signUp(uniqueEmail('pk-delete-account'));
    const userId = await userIdOf(cookie);
    expect((await addPasskey(cookie, await SoftPasskey.create())).status).toBe(200);
    const deleted = await api('/api/v1/me', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(deleted.status).toBe(200);
    const left = await withAdminDb((db) =>
      db.select().from(passkey).where(eq(passkey.userId, userId)),
    );
    expect(left).toEqual([]);
  });
});

describe('passkeyRpId', () => {
  const at = (url: string, rp?: string) => passkeyRpId({ BETTER_AUTH_URL: url, PASSKEY_RP_ID: rp });

  it('is the Desk host unless a parent domain of it is configured', () => {
    expect(at('http://localhost:8787')).toBe('localhost');
    expect(at('https://app.example.com')).toBe('app.example.com');
    expect(at('https://app.example.com', 'example.com')).toBe('example.com');
    expect(at('https://app.example.com', ' Example.COM ')).toBe('example.com');
    expect(at('https://app.example.com', 'app.example.com')).toBe('app.example.com');
  });

  it('ignores a value that does not cover the Desk host', () => {
    expect(at('https://app.example.com', 'other.com')).toBe('app.example.com');
    expect(at('https://app.example.com', 'ample.com')).toBe('app.example.com');
    expect(at('https://app.example.com', 'com')).toBe('app.example.com');
    expect(at('https://app.example.com', '')).toBe('app.example.com');
  });
});
