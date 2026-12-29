/** The shared secret inside an `otpauth://` URI, or null when the URI has none. */
export function secretFromUri(uri: string): string | null {
  try {
    return new URL(uri).searchParams.get('secret') || null;
  } catch {
    return null;
  }
}

/** "JBSW Y3DP EHPK 3PXP": easier to read and to type into an authenticator app. */
export function groupSecret(secret: string): string {
  return secret.match(/.{1,4}/g)?.join(' ') ?? secret;
}

/** A pasted code often carries spaces; nothing else is changed (backup codes keep their dash). */
export function normalizeCode(value: string): string {
  return value.replace(/\s+/g, '');
}

/** The text of the downloadable backup-codes file. */
export function backupCodesFile(codes: readonly string[]): string {
  return [
    'KNOQRA backup codes',
    '',
    'Each code works once. Keep them somewhere safe: anyone with a code and your password',
    'can sign in. You will not be shown them again.',
    '',
    codes.join('\n'),
    '',
  ].join('\n');
}

/** True when a sign-in answer says the password was right but a second factor is still needed. */
export function needsTwoFactor(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    'twoFactorRedirect' in data &&
    data.twoFactorRedirect === true
  );
}

// --- A sign-in waiting for its code ---------------------------------------------------------------

/**
 * How long a sign-in waits for its code: Better Auth keeps the pending sign-in in its `two_factor`
 * cookie for 10 minutes (its default, which the API keeps), and so does a web link's step.
 */
export const TWO_FACTOR_PENDING_MS = 10 * 60_000;

/** This browser's note of a sign-in waiting for its code: when it runs out, in ms since 1970. */
export const TWO_FACTOR_PENDING_KEY = 'knoqra.twoFactorPending';

/** The same note in memory, for a browser that keeps nothing in storage (it lasts until a reload). */
let pendingUntil = 0;

/**
 * Notes that a sign-in in this browser is waiting for its code: the password was right (or the
 * web link was), and Better Auth wants the second factor. Call it just before opening /two-factor.
 * The note holds a time only, nothing about the account.
 */
export function markTwoFactorPending(now: number = Date.now()): void {
  pendingUntil = now + TWO_FACTOR_PENDING_MS;
  try {
    localStorage.setItem(TWO_FACTOR_PENDING_KEY, String(pendingUntil));
  } catch {
    // Storage is blocked: the note in memory carries the step this visit.
  }
}

/** The sign-in finished (or another one replaced it): nothing waits for a code any more. */
export function clearTwoFactorPending(): void {
  pendingUntil = 0;
  try {
    localStorage.removeItem(TWO_FACTOR_PENDING_KEY);
  } catch {
    // Nothing was stored.
  }
}

/**
 * Whether a sign-in in this browser may be waiting for its code, so /two-factor has something to
 * confirm. When storage cannot be read, the answer is yes: the page shows its code step as it
 * always did (a stale step says the sign-in timed out), rather than sending a real sign-in back.
 */
export function twoFactorPending(now: number = Date.now()): boolean {
  if (pendingUntil > now) return true;
  let stored: string | null;
  try {
    stored = localStorage.getItem(TWO_FACTOR_PENDING_KEY);
  } catch {
    return true;
  }
  // No note, but storage that cannot keep one (it reads, yet refuses to write) may have lost the
  // note of a real sign-in on a reload: show the step then too.
  if (stored === null) return !storageKeepsNotes();
  const until = Number(stored);
  return Number.isFinite(until) && until > now;
}

const PROBE_KEY = `${TWO_FACTOR_PENDING_KEY}.probe`;

/** Whether this browser's storage takes a write, so a missing note means there never was one. */
function storageKeepsNotes(): boolean {
  try {
    localStorage.setItem(PROBE_KEY, '1');
    localStorage.removeItem(PROBE_KEY);
    return true;
  } catch {
    return false;
  }
}

/**
 * Better Auth's answers that mean the sign-in waiting for its code is gone: its cookie expired or
 * was spent, or too many wrong codes used up the challenge. A reload must not offer that step again.
 */
const ENDED_CODES = new Set(['INVALID_TWO_FACTOR_COOKIE', 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE']);

/** Whether a failed code check ended the sign-in, so the note of it should go. */
export function twoFactorEnded(error: { code?: string | undefined } | null | undefined): boolean {
  return Boolean(error?.code && ENDED_CODES.has(error.code));
}

/** Where /two-factor sends a visit, or null to show the code step. */
export type TwoFactorLanding =
  | { kind: 'next'; href: string }
  | { kind: 'desk' }
  | { kind: 'sign-in'; next?: string }
  | null;

/**
 * Where /two-factor goes. Signed in (a second tab, a back button): on to `next` or the Desk, as
 * there is nothing to verify. Signed out with no sign-in waiting for its code (the address opened
 * directly, or an old tab): to sign in, keeping `next`. A sign-in that waits shows the code step,
 * and so does a session check that could not reach the server while one waits.
 */
export function twoFactorLanding(
  status: 'authenticated' | 'unauthenticated' | 'unreachable',
  pending: boolean,
  next: string | undefined,
): TwoFactorLanding {
  if (status === 'authenticated') return next ? { kind: 'next', href: next } : { kind: 'desk' };
  if (pending) return null;
  return next ? { kind: 'sign-in', next } : { kind: 'sign-in' };
}
