import { parseArgs } from 'node:util';
import { createDb, user } from '@knoqra/db';
import { eq, sql } from 'drizzle-orm';
import { resetTwoFactor, sendResetNotice } from '../src/account/two-factor-reset';
import { emailSenderFor } from '../src/lib/email';

/**
 * Self-hosted KNOQRA: turns two-factor sign-in off for one person who lost their authenticator and
 * every backup code (docs/self-host.md, "Two-factor recovery"). Run it only after checking it is
 * really the account's owner asking.
 *
 *   pnpm --filter @knoqra/api two-factor:reset --email person@example.com          (shows the account)
 *   pnpm --filter @knoqra/api two-factor:reset --email person@example.com --yes    (resets it)
 *
 * Reads DATABASE_URL. It removes the authenticator secret, the backup codes, every passkey, every
 * trusted device and every session of the account, then emails its address when RESEND_API_KEY and
 * EMAIL_FROM are set. Open Desk tabs of the account lose their live updates at their next reload.
 */
const USAGE = 'usage: two-factor:reset --email <address> [--yes]';

const say = (line: string) => process.stdout.write(`${line}\n`);

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { email: { type: 'string' }, yes: { type: 'boolean', default: false } },
  });
  const address = values.email?.trim().toLowerCase();
  if (!address) throw new Error(USAGE);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Set DATABASE_URL to the KNOQRA database.');
  const handle = createDb(url);
  try {
    const [account] = await handle.db
      .select({ id: user.id, email: user.email, twoFactorEnabled: user.twoFactorEnabled })
      .from(user)
      .where(eq(sql`lower(${user.email})`, address))
      .limit(1);
    if (!account) throw new Error('No account has that email address.');
    say(`Account ${account.id}: two-factor is ${account.twoFactorEnabled ? 'on' : 'off'}.`);
    if (!values.yes) {
      say('Nothing changed. Run again with --yes to reset its two-factor sign-in.');
      return;
    }
    const done = await resetTwoFactor(handle.db, account.id);
    if (!done) throw new Error('The account was deleted meanwhile. Nothing changed.');
    say(
      `Two-factor is off. Removed ${done.passkeysRemoved} passkey(s) and ${done.trustedDevicesRemoved} trusted device(s), and ended ${done.sessionsEnded} session(s).`,
    );
    const env = {
      APP_ENV: 'production' as const,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL ?? 'http://localhost:5173',
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      EMAIL_FROM: process.env.EMAIL_FROM,
      EMAIL_REPLY_TO: process.env.EMAIL_REPLY_TO,
      EMAIL_POSTAL_ADDRESS: process.env.EMAIL_POSTAL_ADDRESS,
    };
    if (env.RESEND_API_KEY && env.EMAIL_FROM) {
      await sendResetNotice(env, done, emailSenderFor(env));
      say('The account address was emailed about the reset.');
    } else {
      say(
        'No email was sent (RESEND_API_KEY and EMAIL_FROM are not set). Tell the person yourself.',
      );
    }
  } finally {
    await handle.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
