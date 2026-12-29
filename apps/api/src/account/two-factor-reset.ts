import {
  type Database,
  passkey,
  session,
  type Tx,
  twoFactor,
  user,
  verification,
} from '@knoqra/db';
import { and, eq, like } from 'drizzle-orm';
import { membershipOrgIds } from '../auth/workspace';
import { twoFactorChangedEmail } from '../email/templates';
import { emailContext } from '../email/welcome';
import type { Env } from '../env';
import type { EmailSender } from '../lib/email';
import { logger } from '../lib/logger';
import { closeUserSockets } from '../lib/realtime';

/**
 * The operator's way back in for someone who lost every way to pass two-factor: the authenticator,
 * every backup code, and any session or passkey that could still step up. Only an operator runs it,
 * after checking it is really the account's owner (docs/self-host.md; KNOQRA Cloud has an admin
 * action for it). Nobody can do it to their own account over the API.
 *
 * In one transaction it turns two-factor off and removes the authenticator secret and backup codes,
 * every passkey, every "trust this device" row and every session of the user. The person then signs
 * in with the password alone and sets two-factor up again.
 */
export interface TwoFactorResetDone {
  userId: string;
  email: string;
  sessionsEnded: number;
  passkeysRemoved: number;
  trustedDevicesRemoved: number;
}

/**
 * Resets two-factor for `userId` in one transaction. Null when there is no such user. `record` runs
 * in the same transaction once the reset is done (an audit row, say): if it throws, nothing changes.
 */
export async function resetTwoFactor(
  db: Database,
  userId: string,
  record?: (tx: Tx, done: TwoFactorResetDone) => Promise<void>,
  now = new Date(),
): Promise<TwoFactorResetDone | null> {
  return db.transaction(async (tx) => {
    const [account] = await tx
      .update(user)
      .set({ twoFactorEnabled: false, updatedAt: now })
      .where(eq(user.id, userId))
      .returning({ id: user.id, email: user.email });
    if (!account) return null;
    await tx.delete(twoFactor).where(eq(twoFactor.userId, userId));
    const passkeys = await tx
      .delete(passkey)
      .where(eq(passkey.userId, userId))
      .returning({ id: passkey.id });
    const trusted = await tx
      .delete(verification)
      .where(and(like(verification.identifier, 'trust-device-%'), eq(verification.value, userId)))
      .returning({ id: verification.id });
    const sessions = await tx
      .delete(session)
      .where(eq(session.userId, userId))
      .returning({ id: session.id });
    const done: TwoFactorResetDone = {
      userId: account.id,
      email: account.email,
      sessionsEnded: sessions.length,
      passkeysRemoved: passkeys.length,
      trustedDevicesRemoved: trusted.length,
    };
    if (record) await record(tx, done);
    return done;
  });
}

/**
 * After a reset from the Worker: closes the user's realtime sockets in every workspace they are in
 * (their sessions were deleted, which Better Auth's session hook never sees), and emails the account
 * address. The email goes through `background`, so the answer does not wait for it; a failure is
 * logged, never thrown.
 */
export async function afterTwoFactorReset(
  env: Env,
  db: Database,
  done: TwoFactorResetDone,
  email: EmailSender,
  background: (promise: Promise<unknown>) => void,
  at = Date.now(),
): Promise<void> {
  try {
    await closeUserSockets(env, await membershipOrgIds(db, done.userId), done.userId, at);
  } catch (error) {
    logger.error('account.two_factor_reset_sockets_failed', {
      userId: done.userId,
      error: error instanceof Error ? error : 'unknown',
    });
  }
  background(sendResetNotice(env, done, email));
}

/** Emails the account address that support reset its two-factor sign-in. Never throws. */
export async function sendResetNotice(
  env: Pick<Env, 'BETTER_AUTH_URL' | 'EMAIL_POSTAL_ADDRESS' | 'EMAIL_REPLY_TO'>,
  done: Pick<TwoFactorResetDone, 'userId' | 'email'>,
  email: EmailSender,
): Promise<void> {
  try {
    const message = twoFactorChangedEmail(emailContext(env), {
      email: done.email,
      change: 'reset',
    });
    await email.send({ to: done.email, ...message });
  } catch (error) {
    logger.error('account.two_factor_reset_notice_failed', {
      userId: done.userId,
      error: error instanceof Error ? error : 'unknown',
    });
  }
}
