import { type Database, user, userPrefs, verification } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import {
  announceNewsletterChange,
  saveNewsletterChoice,
  takeHeldNewsletterOptIn,
} from '../email/newsletter';
import { sendWelcomeEmail, welcomeFacts } from '../email/welcome';
import type { Env } from '../env';
import type { EmailSender } from '../lib/email';
import { logger } from '../lib/logger';
import { firstMembershipOrgId } from './workspace';

/**
 * How long the link in the confirmation email works. Sign-up does not wait for it: the account
 * works at once, and only the mail that carries what the person typed (the welcome email, the
 * mailing list) waits for the address to be proven.
 */
export const CONFIRM_LINK_HOURS = 24;

/**
 * The welcome email goes out when the address is confirmed within this long of sign-up: the life
 * of the sign-up link.
 */
const WELCOME_WINDOW_MS = CONFIRM_LINK_HOURS * 60 * 60 * 1000;

/**
 * The welcome email an account is owed waits in Better Auth's `verification` table, one row per
 * user, from sign-up until the address is confirmed. Only an account with this row gets a welcome
 * then; its age alone cannot say whether it already had one. Accounts created before the 2026-11-25
 * deploy got their welcome at sign-up. Accounts created after that deploy and before this row
 * existed had their welcome held back without a row, so they get none when they confirm (a gap left
 * as is: docs/pro/email.md has the check). The value is the user id, so deleting the account
 * removes the row with the user's other tokens (account/delete-account.ts).
 */
const HELD_WELCOME = 'welcome-email:';

/** Holds back the welcome email of an account just created, until its address is confirmed. */
export async function holdWelcomeEmail(
  db: Database,
  userId: string,
  createdAt: Date,
): Promise<void> {
  await db.insert(verification).values({
    id: crypto.randomUUID(),
    identifier: `${HELD_WELCOME}${userId}`,
    value: userId,
    expiresAt: new Date(createdAt.getTime() + WELCOME_WINDOW_MS),
    createdAt,
    updatedAt: createdAt,
  });
}

/**
 * Removes the account's held welcome, if any. True when one was waiting and had not run out. The
 * delete is one statement, so of two confirmations at once only one gets the row.
 */
async function takeHeldWelcomeEmail(db: Database, userId: string, now: Date): Promise<boolean> {
  const removed = await db
    .delete(verification)
    .where(eq(verification.identifier, `${HELD_WELCOME}${userId}`))
    .returning({ expiresAt: verification.expiresAt });
  return removed.some((row) => row.expiresAt.getTime() > now.getTime());
}

/** The Desk page the confirmation email links to (apps/web/src/routes/confirm-email.tsx). */
export const CONFIRM_PAGE_PATH = '/confirm-email';

/**
 * The link in the confirmation email: a Desk page that confirms the address only when the person
 * presses its button. Better Auth's own link (`/api/auth/verify-email`) confirms on a plain GET,
 * and mail services that check links fetch every link as the message arrives, which would confirm
 * an address nobody looked at. The link carries only the token: nothing a client sent at sign-up
 * (a callback path, say) goes into a message to an address nobody has proven.
 */
export function confirmationPageLink(deskOrigin: string, token: string): string {
  const link = new URL(CONFIRM_PAGE_PATH, deskOrigin);
  link.searchParams.set('token', token);
  return link.href;
}

/**
 * Whether the account was created within the life of a sign-up link: the confirmation email then
 * says so. An older account asking for a link (two-factor needs a confirmed address) is told it
 * is a check of the address, not a new account.
 */
export function isNewAccount(createdAt: Date | string, now: Date = new Date()): boolean {
  return now.getTime() - new Date(createdAt).getTime() <= WELCOME_WINDOW_MS;
}

export interface ConfirmedUser {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
}

/**
 * Runs once the address is confirmed (the button on the page the confirmation email links to).
 * The welcome goes out only for an account whose sign-up held it back, within 24 hours of sign-up,
 * and only once. The database work happens now, during the request; the mail and the mailing-list
 * update go out in the background. Never throws: the address is confirmed either way.
 */
export async function afterEmailConfirmed(
  env: Env,
  db: Database,
  email: EmailSender,
  confirmed: ConfirmedUser,
  background: (promise: Promise<unknown>) => void,
  now: Date = new Date(),
): Promise<void> {
  try {
    // Only an opt-in that was held back for this address goes to the list now. One that was not
    // (an account from before opt-ins were held) reached the list when it was made.
    const held = await takeHeldNewsletterOptIn(db, confirmed.id, now);
    const [prefs] = await db
      .select({ newsletter: userPrefs.newsletter })
      .from(userPrefs)
      .where(eq(userPrefs.userId, confirmed.id))
      .limit(1);
    const newsletter = prefs?.newsletter === true;
    if (held && newsletter) {
      background(
        announceNewsletterChange(env, {
          userId: confirmed.id,
          email: confirmed.email,
          name: confirmed.name,
          subscribed: true,
          source: 'email-confirmed',
        }),
      );
    }
    const welcomeHeld = await takeHeldWelcomeEmail(db, confirmed.id, now);
    if (!welcomeHeld || !isNewAccount(confirmed.createdAt, now)) return;
    const organizationId = await firstMembershipOrgId(db, confirmed.id);
    if (!organizationId) return;
    const facts = await welcomeFacts(env, db, organizationId);
    background(sendWelcomeEmail(env, email, confirmed, facts, newsletter));
  } catch (error) {
    logger.error('email.welcome_prepare_failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}

/**
 * A password reset that went through proves the address: the link only reached its inbox. Marks
 * it confirmed, so whoever holds the address now can turn on two-factor. Sends nothing, and drops
 * a newsletter opt-in that was waiting for the address: the reset proves who holds the address,
 * not who made the opt-in or typed the name on the account. Settings then shows it off.
 */
export async function confirmEmailByReset(
  db: Database,
  userId: string,
  now: Date = new Date(),
): Promise<void> {
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
  if (await takeHeldNewsletterOptIn(db, userId, now)) {
    await saveNewsletterChoice(db, userId, false, now);
  }
}
