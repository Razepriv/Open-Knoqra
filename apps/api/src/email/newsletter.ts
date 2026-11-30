import { type Database, type Tx, userPrefs, verification } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import type { Env } from '../env';
import { logger } from '../lib/logger';

/** A user's newsletter choice, as passed to `ApiExtension.newsletterChanged`. */
export interface NewsletterChange {
  userId: string;
  email: string;
  name: string;
  subscribed: boolean;
  /**
   * Where the choice was made. `email-confirmed`: an opt-in made before the address was confirmed
   * (at sign-up or in Settings), held back until then (`holdNewsletterOptIn`).
   */
  source: 'sign-up' | 'settings' | 'unsubscribe-link' | 'account-deleted' | 'email-confirmed';
}

/**
 * Records the user's newsletter choice and when it was made (the consent record). `user_prefs`
 * is keyed by user and has no tenant policy, so this needs no organization.
 */
export async function saveNewsletterChoice(
  db: Database | Tx,
  userId: string,
  subscribed: boolean,
  at: Date = new Date(),
): Promise<void> {
  await db
    .insert(userPrefs)
    .values({ userId, newsletter: subscribed, newsletterUpdatedAt: at })
    .onConflictDoUpdate({
      target: userPrefs.userId,
      set: { newsletter: subscribed, newsletterUpdatedAt: at, updatedAt: at },
    });
}

/**
 * An opt-in made while the account's address is unconfirmed waits in Better Auth's `verification`
 * table, one row per user, until the address is confirmed. The value is the user id, so deleting
 * the account removes it with the user's other tokens (account/delete-account.ts).
 */
const HELD_OPT_IN = 'newsletter-opt-in:';

/** How long a held opt-in waits for the address to be confirmed. */
const HELD_OPT_IN_DAYS = 365;

/**
 * Holds back the user's opt-in until their address is confirmed: the list would otherwise mail an
 * address nobody has proven, under the name typed at sign-up. Replaces an earlier held opt-in.
 */
export async function holdNewsletterOptIn(
  db: Database | Tx,
  userId: string,
  at: Date = new Date(),
): Promise<void> {
  const identifier = `${HELD_OPT_IN}${userId}`;
  await db.delete(verification).where(eq(verification.identifier, identifier));
  await db.insert(verification).values({
    id: crypto.randomUUID(),
    identifier,
    value: userId,
    expiresAt: new Date(at.getTime() + HELD_OPT_IN_DAYS * 24 * 60 * 60 * 1000),
    createdAt: at,
    updatedAt: at,
  });
}

/**
 * Removes the user's held opt-in, if any. True when one was waiting (and had not run out): only
 * then may the opt-in be passed on. An opt-in made before opt-ins were held reached the list when
 * it was made, and the person may since have left it from a link in a newsletter.
 */
export async function takeHeldNewsletterOptIn(
  db: Database | Tx,
  userId: string,
  at: Date = new Date(),
): Promise<boolean> {
  const removed = await db
    .delete(verification)
    .where(eq(verification.identifier, `${HELD_OPT_IN}${userId}`))
    .returning({ expiresAt: verification.expiresAt });
  return removed.some((row) => row.expiresAt.getTime() > at.getTime());
}

/** The version of the terms and privacy policy shown at sign-up: their "last updated" date. */
export const TERMS_VERSION = '2026-11-21';

/** Records that the user accepted the terms and privacy policy, and which version. */
export async function saveTermsAcceptance(
  db: Database | Tx,
  userId: string,
  at: Date = new Date(),
  version: string = TERMS_VERSION,
): Promise<void> {
  await db
    .insert(userPrefs)
    .values({ userId, termsAcceptedAt: at, termsVersion: version })
    .onConflictDoUpdate({
      target: userPrefs.userId,
      set: { termsAcceptedAt: at, termsVersion: version, updatedAt: at },
    });
}

/** Tells each extension about the change. Never throws: a mailing list being down must not fail the request. */
export async function announceNewsletterChange(env: Env, change: NewsletterChange): Promise<void> {
  for (const extension of env.EXTENSIONS ?? []) {
    if (!extension.newsletterChanged) continue;
    try {
      await extension.newsletterChanged(env, change);
    } catch (error) {
      logger.warn('newsletter.sync_failed', {
        extension: extension.name,
        source: change.source,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
}
