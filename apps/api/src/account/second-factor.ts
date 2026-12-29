import { type Database, twoFactor, user } from '@knoqra/db';
import { APIError } from 'better-auth/api';
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import type { Auth } from '../auth/auth';
import type { Env } from '../env';
import { logger } from '../lib/logger';
import { TWO_FACTOR_LOCK_SECONDS, TWO_FACTOR_MAX_FAILED_CODES } from '../lib/rate-limit';

/**
 * Reads `ACCOUNT_DELETE_TWO_FACTOR`: `on` turns on the second factor of account deletion below,
 * and the refusal of code checks a signed-in user no longer needs (`codeCheckOnly` in
 * auth/auth.ts). Unset, blank or `off` keeps deletion as it was, the password alone. Anything else
 * is off too and logged, so a typo never adds a step.
 */
export function deleteTwoFactorOn(env: Pick<Env, 'ACCOUNT_DELETE_TWO_FACTOR'>): boolean {
  const raw = env.ACCOUNT_DELETE_TWO_FACTOR?.trim().toLowerCase() ?? '';
  if (raw === 'on') return true;
  if (raw !== '' && raw !== 'off') {
    logger.warn('account.delete_two_factor_flag_invalid', { length: raw.length });
  }
  return false;
}

/**
 * The header a client sends with `DELETE /api/v1/me` when it can ask for a two-factor code (`1`):
 * the Desk, and app builds that ask for it. It changes only the wording of the answer when a code
 * is missing, never whether one is needed: a client without it is told to update or use the Desk.
 */
export const DELETE_CODE_HEADER = 'x-knoqra-delete-code';

/**
 * The second factor of account deletion (`DELETE /api/v1/me`), while `deleteTwoFactorOn`. With
 * two-factor on, the password is not enough: the request also carries a code from the
 * authenticator app or a backup code, checked as the sign-in code step checks it.
 *
 * - Better Auth checks the code itself (its TOTP window, its decryption of the secret), on the
 *   session's own user, and only that user: the request reaches it without a pending two-factor
 *   sign-in, and its answer must name the user being deleted. A backup code is used up, as at
 *   sign-in.
 * - Spaces anywhere in the code are left out, as on the sign-in code screens (`123 456`).
 * - The same lock as sign-in: TWO_FACTOR_MAX_FAILED_CODES wrong codes in a row lock the account's
 *   codes for TWO_FACTOR_LOCK_SECONDS. The count is the two-factor row's own, so wrong codes here
 *   and wrong sign-in codes add up, and a right code at either place starts it again.
 */
export type SecondFactorCheck =
  /** Two-factor is off for this user: the password alone confirms. */
  | 'not_required'
  | 'ok'
  /** Two-factor is on and the request has no code. Counts as no attempt. */
  | 'missing'
  | 'wrong'
  /**
   * An authenticator code the caller says was already accepted (`SecondFactorOptions.usedCode`):
   * refused without a check, and not counted toward the lock.
   */
  | 'reused'
  /** Too many wrong codes in a row: nothing is checked until the lock ends. */
  | 'locked';

export interface SecondFactorOptions {
  /**
   * True when this authenticator code (six digits, spaces left out) was already accepted and may
   * still be valid. Asked only once the codes are not locked, before Better Auth checks the code.
   */
  usedCode?: (code: string) => Promise<boolean>;
}

/** A code from an authenticator app: six digits. A backup code looks like `AbC12-dE34f`. */
const TOTP_CODE = /^\d{6}$/;

/** Better Auth's answers for a code that is not right: the only ones counted toward the lock. */
const WRONG_CODE_ERRORS: ReadonlySet<string> = new Set(['INVALID_CODE', 'INVALID_BACKUP_CODE']);

/** A pending two-factor sign-in's cookie, under any prefix (`better-auth.two_factor`). */
const TWO_FACTOR_CHALLENGE_COOKIE = /(^|\.)two_factor$/;

export async function checkSecondFactor(
  auth: Auth,
  db: Database,
  userId: string,
  headers: Headers,
  code: string | undefined,
  now = new Date(),
  options: SecondFactorOptions = {},
): Promise<SecondFactorCheck> {
  // The user row, not the session's copy of it, which may predate turning two-factor on.
  const [account] = await db
    .select({ twoFactorEnabled: user.twoFactorEnabled })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (account?.twoFactorEnabled !== true) return 'not_required';
  const [row] = await db
    .select({ id: twoFactor.id, lockedUntil: twoFactor.lockedUntil })
    .from(twoFactor)
    .where(eq(twoFactor.userId, userId))
    .limit(1);
  // No secret and no backup codes: Better Auth has nothing to check either ("TOTP not enabled").
  if (!row) return 'not_required';
  if (row.lockedUntil && row.lockedUntil > now) return 'locked';
  if (row.lockedUntil) await clearEndedLock(db, row.id, now);

  const typed = code?.replace(/\s+/g, '') ?? '';
  if (typed === '') return 'missing';
  if (options.usedCode && TOTP_CODE.test(typed) && (await options.usedCode(typed))) return 'reused';
  const verdict = await betterAuthVerdict(auth, withoutTwoFactorChallenge(headers), typed, userId);
  if (verdict === 'ok') {
    await db
      .update(twoFactor)
      .set({ failedVerificationCount: 0, lockedUntil: null })
      .where(eq(twoFactor.id, row.id));
    return 'ok';
  }
  if (verdict === 'wrong') await countWrongCode(db, row.id, now);
  return 'wrong';
}

/**
 * True only when the user's backup code list reads back empty: every code was used. A list that
 * cannot be read (no two-factor row, or one Better Auth cannot decrypt, after a secret change say)
 * counts as codes left, so nothing that depends on "no codes left" opens by mistake.
 */
export async function noBackupCodesLeft(auth: Auth, userId: string): Promise<boolean> {
  try {
    const listed = await auth.api.viewBackupCodes({ body: { userId } });
    return Array.isArray(listed.backupCodes) && listed.backupCodes.length === 0;
  } catch (error) {
    logger.warn('account.backup_codes_unreadable', {
      error: error instanceof Error ? error.message : 'unknown',
    });
    return false;
  }
}

/**
 * The request's headers without a pending two-factor sign-in. Better Auth checks a code against
 * the session's user, but when it finds no session (signed out or revoked while this request
 * runs) it falls back to such a sign-in, which may be another account's.
 */
export function withoutTwoFactorChallenge(headers: Headers): Headers {
  const copy = new Headers(headers);
  const cookie = copy.get('cookie');
  if (cookie === null) return copy;
  const kept = cookie
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (part === '') return false;
      const name = part.split('=', 1)[0]?.trim() ?? '';
      return !TWO_FACTOR_CHALLENGE_COOKIE.test(name);
    });
  if (kept.length === 0) copy.delete('cookie');
  else copy.set('cookie', kept.join('; '));
  return copy;
}

/**
 * Better Auth's check of the code for the signed-in user (the request's own session): a TOTP code,
 * or a backup code, which it removes from the list. `wrong` is a code that is not right, the only
 * answer counted toward the lock. `uncounted` is any other refusal: a backup code another request
 * used up at the same moment (as at sign-in), a session that ended meanwhile, or an answer for
 * another user than `userId`.
 */
async function betterAuthVerdict(
  auth: Auth,
  headers: Headers,
  code: string,
  userId: string,
): Promise<'ok' | 'wrong' | 'uncounted'> {
  try {
    const checked = TOTP_CODE.test(code)
      ? await auth.api.verifyTOTP({ body: { code }, headers })
      : await auth.api.verifyBackupCode({ body: { code, disableSession: true }, headers });
    return checked.user.id === userId ? 'ok' : 'uncounted';
  } catch (error) {
    if (!(error instanceof APIError)) throw error;
    const reason = typeof error.body?.code === 'string' ? error.body.code : '';
    if (error.statusCode === 401 && WRONG_CODE_ERRORS.has(reason)) return 'wrong';
    if (error.statusCode === 401 || error.statusCode === 409) return 'uncounted';
    throw error;
  }
}

/** A lock that has run out starts the count again (Better Auth does the same at sign-in). */
async function clearEndedLock(db: Database, id: string, now: Date): Promise<void> {
  await db
    .update(twoFactor)
    .set({ failedVerificationCount: 0, lockedUntil: null })
    .where(and(eq(twoFactor.id, id), lte(twoFactor.lockedUntil, now)));
}

/** One more wrong code, counted atomically; the one that reaches the limit sets the lock. */
async function countWrongCode(db: Database, id: string, now: Date): Promise<void> {
  const [counted] = await db
    .update(twoFactor)
    .set({ failedVerificationCount: sql`coalesce(${twoFactor.failedVerificationCount}, 0) + 1` })
    .where(eq(twoFactor.id, id))
    .returning({ count: twoFactor.failedVerificationCount });
  if ((counted?.count ?? 0) < TWO_FACTOR_MAX_FAILED_CODES) return;
  await db
    .update(twoFactor)
    .set({ lockedUntil: new Date(now.getTime() + TWO_FACTOR_LOCK_SECONDS * 1000) })
    .where(
      and(
        eq(twoFactor.id, id),
        gte(twoFactor.failedVerificationCount, TWO_FACTOR_MAX_FAILED_CODES),
      ),
    );
}
