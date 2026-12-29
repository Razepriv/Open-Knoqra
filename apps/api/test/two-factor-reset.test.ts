import { env } from 'cloudflare:workers';
import { passkey, session, twoFactor, user, verification } from '@knoqra/db';
import { and, eq, like } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { afterTwoFactorReset, resetTwoFactor } from '../src/account/two-factor-reset';
import type { Env } from '../src/env';
import { inMemoryEmailSender, sentEmails } from '../src/lib/email';
import { api, BASE, get, PASSWORD, signUp, uniqueEmail, withAdminDb, withAppDb } from './helpers';
import { currentCode } from './totp-helpers';

/**
 * The operator reset (account/two-factor-reset.ts): for someone who lost their authenticator and
 * every backup code. One transaction turns two-factor off and removes the secret and backup codes,
 * every passkey, every trusted device and every session; then the account address is emailed.
 */

function authPost(path: string, cookie: string, body: unknown): Promise<Response> {
  return api(path, {
    method: 'POST',
    headers: { cookie, origin: BASE, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function withTwoFactor(
  label: string,
): Promise<{ email: string; userId: string; cookie: string }> {
  const email = uniqueEmail(label);
  const cookie = await signUp(email);
  const me = (await (await get('/api/v1/me', cookie)).json()) as { data: { user: { id: string } } };
  const userId = me.data.user.id;
  await withAdminDb((db) =>
    db.update(user).set({ emailVerified: true }).where(eq(user.id, userId)),
  );
  const enable = await authPost('/api/auth/two-factor/enable', cookie, { password: PASSWORD });
  const { totpURI } = (await enable.json()) as { totpURI: string };
  const verify = await authPost('/api/auth/two-factor/verify-totp', cookie, {
    code: await currentCode(totpURI),
  });
  expect(verify.status).toBe(200);
  await withAdminDb(async (db) => {
    await db.insert(passkey).values({
      id: crypto.randomUUID(),
      publicKey: 'test-public-key',
      userId,
      credentialID: `cred-${crypto.randomUUID()}`,
      counter: 0,
      deviceType: 'singleDevice',
      backedUp: false,
    });
    await db.insert(verification).values({
      id: crypto.randomUUID(),
      identifier: `trust-device-${crypto.randomUUID()}`,
      value: userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  });
  return { email, userId, cookie };
}

const leftOver = (userId: string) =>
  withAdminDb(async (db) => {
    const [account] = await db
      .select({ on: user.twoFactorEnabled })
      .from(user)
      .where(eq(user.id, userId));
    const count = async (rows: Promise<unknown[]>) => (await rows).length;
    return {
      on: account?.on === true,
      twoFactor: await count(db.select().from(twoFactor).where(eq(twoFactor.userId, userId))),
      passkeys: await count(db.select().from(passkey).where(eq(passkey.userId, userId))),
      sessions: await count(db.select().from(session).where(eq(session.userId, userId))),
      trusted: await count(
        db
          .select()
          .from(verification)
          .where(
            and(like(verification.identifier, 'trust-device-%'), eq(verification.value, userId)),
          ),
      ),
    };
  });

describe('resetTwoFactor', () => {
  it('turns two-factor off and removes everything that could pass it, in one go', async () => {
    const person = await withTwoFactor('reset-core');
    expect(await leftOver(person.userId)).toEqual({
      on: true,
      twoFactor: 1,
      passkeys: 1,
      sessions: 1,
      trusted: 1,
    });
    const done = await withAppDb((db) => resetTwoFactor(db, person.userId));
    expect(done).toEqual({
      userId: person.userId,
      email: person.email,
      sessionsEnded: 1,
      passkeysRemoved: 1,
      trustedDevicesRemoved: 1,
    });
    expect(await leftOver(person.userId)).toEqual({
      on: false,
      twoFactor: 0,
      passkeys: 0,
      sessions: 0,
      trusted: 0,
    });
    expect((await get('/api/v1/me', person.cookie)).status).toBe(401);
  });

  it('changes nothing when the record in the same transaction fails', async () => {
    const person = await withTwoFactor('reset-core-rollback');
    await expect(
      withAppDb((db) =>
        resetTwoFactor(db, person.userId, async () => {
          throw new Error('audit row refused');
        }),
      ),
    ).rejects.toThrow('audit row refused');
    expect(await leftOver(person.userId)).toEqual({
      on: true,
      twoFactor: 1,
      passkeys: 1,
      sessions: 1,
      trusted: 1,
    });
  });

  it('answers null for someone who does not exist', async () => {
    expect(await withAppDb((db) => resetTwoFactor(db, 'no-such-user'))).toBeNull();
  });

  it('emails the account address afterwards', async () => {
    const person = await withTwoFactor('reset-core-mail');
    const before = sentEmails.length;
    const pending: Promise<unknown>[] = [];
    await withAppDb(async (db) => {
      const done = await resetTwoFactor(db, person.userId);
      if (!done) throw new Error('no reset');
      await afterTwoFactorReset(env as unknown as Env, db, done, inMemoryEmailSender, (p) => {
        pending.push(p);
      });
    });
    await Promise.all(pending);
    const notice = sentEmails.slice(before).filter((m) => m.to === person.email);
    expect(notice).toHaveLength(1);
    expect(notice[0]?.subject).toBe('Two-factor sign-in was reset on your KNOQRA account');
    expect(notice[0]?.text).not.toMatch(/—/);
  });
});
