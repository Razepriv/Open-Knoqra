import { type Database, twoFactor, user, verification } from '@knoqra/db';
import { and, eq, gt, like, lt, or } from 'drizzle-orm';
import type { Env } from '../env';
import { logger } from '../lib/logger';

/**
 * The two-factor step-up (`TWO_FACTOR_STEP_UP`). With two-factor on, turning it off, making new
 * backup codes and adding a passkey need a code typed for that one change, not only the password
 * and a session that once passed two-factor. Otherwise whoever holds a stolen session and the
 * password could turn two-factor off, mint backup codes of their own, or add a passkey of their
 * own (a passkey sign-in counts as a two-factor sign-in), and so get around every later code check
 * (account deletion's among them).
 *
 * `POST /api/v1/me/two-factor/step-up` (routes/me.ts) checks the password and a current code, then
 * opens a door: a random token returned once, bound to one action, one session and the client that
 * typed the code, which works once within STEP_UP_SECONDS. The gate in Better Auth's own before
 * hook (auth/auth.ts) lets `/two-factor/disable` and `/two-factor/generate-backup-codes` through
 * only with that token in STEP_UP_HEADER, and so does `/passkey/confirm-password`, the first step
 * of adding a passkey (auth/passkeys.ts). A sign-in, however fresh, never stands in for it.
 *
 * Every row here lives in Better Auth's `verification` table, under its own identifier prefix:
 * - the door: `2fa-step-up:<action>:<session id>`, value `<user id>:<sha256(token)>`;
 * - an authenticator code already accepted: `2fa-totp-used:<user id>:<sha256(code)>`, so the
 *   sign-in code (or a step-up's) cannot be typed again at a step-up while it is still valid;
 * - a session signed in with a backup code: `2fa-backup-sign-in:<session id>`, which lets a person
 *   who just used their last backup code make new ones without another code.
 */

/** How long a door stays open. */
export const STEP_UP_SECONDS = 5 * 60;

/** The request header that carries a door's token to the change it opens. */
export const STEP_UP_HEADER = 'x-knoqra-step-up';

/** The code of the gate's 403: the change needs a code typed for it (apps/web/src/lib/auth-errors.ts). */
export const TWO_FACTOR_CODE_REQUIRED = 'TWO_FACTOR_CODE_REQUIRED';

/**
 * What a door opens: turning two-factor off, new backup codes, adding a passkey, or (KNOQRA Cloud)
 * an admin's reset of another person's two-factor, which needs the admin's own code.
 */
export const STEP_UP_ACTIONS = [
  'disable',
  'generate-backup-codes',
  'add-passkey',
  'admin-reset',
] as const;
export type StepUpAction = (typeof STEP_UP_ACTIONS)[number];

/**
 * The Better Auth two-factor paths the gate in auth/auth.ts holds, and the door each needs. Adding
 * a passkey is held in its own plugin (auth/passkeys.ts), where the password is typed again.
 */
export const STEP_UP_GATED_PATHS: Readonly<Record<string, StepUpAction>> = {
  '/two-factor/disable': 'disable',
  '/two-factor/generate-backup-codes': 'generate-backup-codes',
};

/**
 * An authenticator code stays valid for up to about 90 seconds (Better Auth accepts the codes of
 * the period before and after the current one). Kept a little longer than that.
 */
export const TOTP_USED_SECONDS = 2 * 60;

/** How long after a backup-code sign-in that session may make new codes without a code. */
export const BACKUP_SIGN_IN_SECONDS = 15 * 60;

/** A door token: 32 random bytes, base64url. Anything else is refused before any lookup. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** A code from an authenticator app: six digits (the same test as account/second-factor.ts). */
const TOTP_CODE = /^\d{6}$/;

/**
 * Reads `TWO_FACTOR_STEP_UP`, the same way as `ACCOUNT_DELETE_TWO_FACTOR`: `on` turns the gate on.
 * Unset, blank or `off` keeps turning two-factor off, new backup codes and adding a passkey as
 * they were, the password alone. Anything else is off too and logged, so a typo never adds a step.
 */
export function twoFactorStepUpOn(env: Pick<Env, 'TWO_FACTOR_STEP_UP'>): boolean {
  const raw = env.TWO_FACTOR_STEP_UP?.trim().toLowerCase() ?? '';
  if (raw === 'on') return true;
  if (raw !== '' && raw !== 'off') {
    logger.warn('auth.two_factor_step_up_flag_invalid', { length: raw.length });
  }
  return false;
}

/** Hex SHA-256, for keeping a token's hash rather than the token. */
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 32 random bytes, base64url. */
export function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function doorId(action: StepUpAction, sessionId: string): string {
  return `2fa-step-up:${action}:${sessionId}`;
}

/**
 * True when the user row (not a session's copy of it) has two-factor on and a secret to check
 * codes against: the accounts the gate holds. Setup, a setup still waiting for its first code and
 * accounts without two-factor are left alone.
 */
export async function twoFactorActive(db: Database, userId: string): Promise<boolean> {
  const [account] = await db
    .select({ on: user.twoFactorEnabled })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (account?.on !== true) return false;
  const [row] = await db
    .select({ id: twoFactor.id })
    .from(twoFactor)
    .where(eq(twoFactor.userId, userId))
    .limit(1);
  return row !== undefined;
}

/**
 * Deletes the user's own expired rows of the three kinds this file writes (doors, used codes,
 * backup-code sign-ins). Better Auth cleans only the identifiers it looks up itself, so without
 * this they would pile up; each write sweeps first, which keeps a handful of rows per user.
 */
async function sweepExpired(db: Database, userId: string, now: Date): Promise<void> {
  await db
    .delete(verification)
    .where(
      and(
        lt(verification.expiresAt, now),
        or(
          and(
            like(verification.identifier, '2fa-step-up:%'),
            like(verification.value, `${userId}:%`),
          ),
          and(
            like(verification.identifier, `2fa-totp-used:${userId}:%`),
            eq(verification.value, userId),
          ),
          and(
            like(verification.identifier, '2fa-backup-sign-in:%'),
            eq(verification.value, userId),
          ),
        ),
      ),
    );
}

/**
 * Opens a door for `action` on this session and returns its token, which only this answer ever
 * holds. An older door of the same action and session closes.
 */
export async function openStepUp(
  db: Database,
  input: { action: StepUpAction; sessionId: string; userId: string },
  now = new Date(),
): Promise<string> {
  const token = randomToken();
  const identifier = doorId(input.action, input.sessionId);
  await sweepExpired(db, input.userId, now);
  await db.delete(verification).where(eq(verification.identifier, identifier));
  await db.insert(verification).values({
    id: crypto.randomUUID(),
    identifier,
    value: `${input.userId}:${await sha256(token)}`,
    expiresAt: new Date(now.getTime() + STEP_UP_SECONDS * 1000),
    createdAt: now,
    updatedAt: now,
  });
  return token;
}

/**
 * Uses up the door for `action` on this session when `token` is its own and it has not expired.
 * One statement finds, checks and deletes the row, so two requests with the same token cannot
 * both get through. False for anything else; a wrong token leaves the door as it was.
 */
export async function consumeStepUp(
  db: Database,
  input: { action: StepUpAction; sessionId: string; userId: string; token: string | null },
  now = new Date(),
): Promise<boolean> {
  const { token } = input;
  if (!token || !TOKEN_SHAPE.test(token)) return false;
  const used = await db
    .delete(verification)
    .where(
      and(
        eq(verification.identifier, doorId(input.action, input.sessionId)),
        eq(verification.value, `${input.userId}:${await sha256(token)}`),
        gt(verification.expiresAt, now),
      ),
    )
    .returning({ id: verification.id });
  return used.length > 0;
}

/** The code as it is checked: spaces left out, as on the sign-in code screens. */
export function typedCode(code: string | undefined | null): string {
  return code?.replace(/\s+/g, '') ?? '';
}

async function totpUsedId(userId: string, code: string): Promise<string> {
  return `2fa-totp-used:${userId}:${await sha256(`${userId}:${code}`)}`;
}

/** True when this authenticator code was already accepted for the user and may still be valid. */
export async function totpCodeUsed(
  db: Database,
  userId: string,
  code: string,
  now = new Date(),
): Promise<boolean> {
  const typed = typedCode(code);
  if (!TOTP_CODE.test(typed)) return false;
  const [row] = await db
    .select({ id: verification.id })
    .from(verification)
    .where(
      and(
        eq(verification.identifier, await totpUsedId(userId, typed)),
        eq(verification.value, userId),
        gt(verification.expiresAt, now),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Records an accepted authenticator code (a backup code is used up by Better Auth itself). */
export async function rememberTotpCode(
  db: Database,
  userId: string,
  code: string,
  now = new Date(),
): Promise<void> {
  const typed = typedCode(code);
  if (!TOTP_CODE.test(typed)) return;
  await sweepExpired(db, userId, now);
  await db.insert(verification).values({
    id: crypto.randomUUID(),
    identifier: await totpUsedId(userId, typed),
    value: userId,
    expiresAt: new Date(now.getTime() + TOTP_USED_SECONDS * 1000),
    createdAt: now,
    updatedAt: now,
  });
}

function backupSignInId(sessionId: string): string {
  return `2fa-backup-sign-in:${sessionId}`;
}

/** Marks a session created by a backup-code sign-in, for BACKUP_SIGN_IN_SECONDS. */
export async function rememberBackupSignIn(
  db: Database,
  sessionId: string,
  userId: string,
  now = new Date(),
): Promise<void> {
  await sweepExpired(db, userId, now);
  await db.insert(verification).values({
    id: crypto.randomUUID(),
    identifier: backupSignInId(sessionId),
    value: userId,
    expiresAt: new Date(now.getTime() + BACKUP_SIGN_IN_SECONDS * 1000),
    createdAt: now,
    updatedAt: now,
  });
}

/** True when this session was signed in with a backup code within BACKUP_SIGN_IN_SECONDS. */
export async function signedInWithBackupCode(
  db: Database,
  sessionId: string,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  const [row] = await db
    .select({ id: verification.id })
    .from(verification)
    .where(
      and(
        eq(verification.identifier, backupSignInId(sessionId)),
        eq(verification.value, userId),
        gt(verification.expiresAt, now),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Deletes every "trust this device" row of the user, so no device skips the code once two-factor
 * is on again. Better Auth names them `trust-device-<random>` with the user id as the value.
 */
export async function forgetTrustedDevices(db: Database, userId: string): Promise<number> {
  const removed = await db
    .delete(verification)
    .where(and(like(verification.identifier, 'trust-device-%'), eq(verification.value, userId)))
    .returning({ id: verification.id });
  return removed.length;
}
