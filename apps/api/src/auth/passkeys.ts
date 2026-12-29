import type { PasskeyOptions } from '@better-auth/passkey';
import type { Database } from '@knoqra/db';
import type { BetterAuthPlugin } from 'better-auth';
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  sensitiveSessionMiddleware,
} from 'better-auth/api';
import { z } from 'zod';
import type { Env } from '../env';
import { DisplayName } from '../lib/schemas';
import {
  consumeStepUp,
  randomToken,
  STEP_UP_HEADER,
  STEP_UP_SECONDS,
  sha256,
  TWO_FACTOR_CODE_REQUIRED,
  twoFactorActive,
  twoFactorStepUpOn,
} from './step-up';

/*
 * Passkeys (M9): sign in with Face ID, a fingerprint or the device PIN instead of a password.
 * Account security, not identity: the face or fingerprint never leaves the device, and a passkey
 * proves who holds the device, not who the person is.
 *
 * A passkey sign-in counts as a two-factor sign-in (auth.ts, twoFactorVerifiedAtFor): every
 * passkey must check the person on the device (user verification "required", checked by the
 * server on every sign-in), so it is something you have and something you are or know, and it
 * only works on this site. So that adding one is never an easier way to a two-factor session than
 * entering a code:
 *
 * - the password is typed again first, and opens the door for one passkey, from this session,
 *   for PASSKEY_CONFIRM_SECONDS (a stolen session alone cannot add a key that outlives it);
 * - an account with two-factor on adds passkeys only from a sign-in that passed two-factor;
 * - while TWO_FACTOR_STEP_UP is on, such an account also types a current code for that passkey
 *   (auth/step-up.ts): the password typed again goes through only with a step-up token, so a
 *   stolen session and the password cannot add a passkey that signs in with two-factor credit.
 *   The door it opens is then also tied to the browser that typed the code (a signed cookie,
 *   PASSKEY_ADD_COOKIE), so a copy of the session cannot use a door its owner opened. A session
 *   too close to Better Auth's limit below is told so before a code is asked for (passkeyTooLate),
 *   so no code is spent on an add that would run out of time;
 * - Better Auth also wants a session signed in within the last day (SESSION_NOT_FRESH).
 */

/** How long a password typed again keeps adding one passkey open for the session that typed it. */
export const PASSKEY_CONFIRM_SECONDS = 5 * 60;

/** The Desk maps these codes to its own copy (apps/web/src/lib/auth-errors.ts). */
export const PASSKEY_CONFIRMATION_REQUIRED = 'PASSKEY_CONFIRMATION_REQUIRED';
export const PASSKEY_TWO_FACTOR_REQUIRED = 'PASSKEY_TWO_FACTOR_REQUIRED';

/** Better Auth's paths that ask a device to make a passkey for the signed-in user and save it. */
const REGISTER_OPTIONS_PATH = '/passkey/generate-register-options';
const REGISTER_PATH = '/passkey/verify-registration';
const CONFIRM_PATH = '/passkey/confirm-password';
/** The cookie that ties a door opened with a two-factor code to the browser that typed it. */
const PASSKEY_ADD_COOKIE = 'passkey_add';

/**
 * Better Auth refuses to add a passkey from a session signed in `freshAge` ago or more. When a code
 * is typed first, the add is refused this long before that, so the code is never spent on an add
 * that runs out of time: the step-up token lives STEP_UP_SECONDS, the door it opens
 * PASSKEY_CONFIRM_SECONDS, and a minute covers the time the requests themselves take (each token
 * and door is stamped after the password and code are checked).
 */
export const PASSKEY_CODE_MARGIN_SECONDS = STEP_UP_SECONDS + PASSKEY_CONFIRM_SECONDS + 60;

/**
 * True when a session signed in at `signedInAt` has less than `marginSeconds` left before Better
 * Auth calls it not fresh (`freshAgeSeconds`, 0 for never). The margin is at most half of
 * `freshAgeSeconds`, so a short `freshAge` never refuses every session.
 */
export function passkeyTooLate(
  signedInAt: Date | string | undefined,
  freshAgeSeconds: number,
  marginSeconds: number,
  now: number = Date.now(),
): boolean {
  if (freshAgeSeconds === 0) return false;
  const margin = Math.min(marginSeconds, Math.floor(freshAgeSeconds / 2));
  return now - new Date(signedInAt ?? 0).getTime() >= (freshAgeSeconds - margin) * 1000;
}

/**
 * Passkey paths that are blocked: renaming (the Desk names a passkey when it is added and never
 * renames one).
 */
export const BLOCKED_PASSKEY_PATHS: readonly string[] = ['/passkey/update-passkey'];

/**
 * The relying-party ID passkeys are made for: PASSKEY_RP_ID when it is the host of BETTER_AUTH_URL
 * or a parent domain of it, otherwise that host. A passkey works on its RP ID and every host
 * under it, and nowhere else.
 */
export function passkeyRpId(env: Pick<Env, 'BETTER_AUTH_URL' | 'PASSKEY_RP_ID'>): string {
  const host = new URL(env.BETTER_AUTH_URL).hostname.toLowerCase();
  const wanted = env.PASSKEY_RP_ID?.trim().toLowerCase();
  if (!wanted || wanted === host) return host;
  // A parent domain, never a bare top-level label such as `com` (no browser accepts one).
  return wanted.includes('.') && host.endsWith(`.${wanted}`) ? wanted : host;
}

/**
 * Better Auth's passkey plugin options. The origin is only the Desk's: a ceremony answered on any
 * other page is refused, the mobile app's scheme included (it signs in with a password).
 */
export function passkeyOptions(env: Pick<Env, 'BETTER_AUTH_URL' | 'PASSKEY_RP_ID'>) {
  return {
    rpID: passkeyRpId(env),
    origin: new URL(env.BETTER_AUTH_URL).origin,
    authenticatorSelection: {
      // Discoverable, so the sign-in page needs no email; and always Face ID, a fingerprint or
      // the device PIN, never a tap alone.
      residentKey: 'required',
      userVerification: 'required',
    },
  } satisfies PasskeyOptions;
}

interface SignedIn {
  session: { id: string; createdAt?: Date | string; twoFactorVerifiedAt?: Date | string | null };
  user: { id: string; twoFactorEnabled?: boolean | null };
}

/** True when the account has two-factor on and this session's sign-in did not pass it. */
export function needsTwoFactorSignIn(current: SignedIn): boolean {
  return current.user.twoFactorEnabled === true && !current.session.twoFactorVerifiedAt;
}

function assertTwoFactorSignIn(current: SignedIn): void {
  if (!needsTwoFactorSignIn(current)) return;
  throw new APIError('FORBIDDEN', {
    code: PASSKEY_TWO_FACTOR_REQUIRED,
    message: 'Sign in again with your two-factor code to add a passkey',
  });
}

function codeRequired(): APIError {
  return new APIError('FORBIDDEN', {
    code: TWO_FACTOR_CODE_REQUIRED,
    message: 'Enter a code from your authenticator app, or a backup code, to add a passkey',
  });
}

/** Better Auth's own answer for a session signed in too long ago to add a passkey. */
function notFresh(): APIError {
  return new APIError('FORBIDDEN', { code: 'SESSION_NOT_FRESH', message: 'Session is not fresh' });
}

function passwordRequired(): APIError {
  return new APIError('FORBIDDEN', {
    code: PASSKEY_CONFIRMATION_REQUIRED,
    message: 'Confirm your password to add a passkey',
  });
}

function invalidPassword(): APIError {
  return new APIError('BAD_REQUEST', { code: 'INVALID_PASSWORD', message: 'Invalid password' });
}

/** The verification row that holds one session's typed password, keyed by the session id. */
function confirmationId(sessionId: string): string {
  return `passkey-add:${sessionId}`;
}

/** A passkey name, when one is sent: the rules of a display name (lib/schemas.ts). */
function assertPasskeyName(name: unknown): void {
  if (name === undefined || name === null) return;
  if (typeof name === 'string' && name.trim() === '') return;
  if (!DisplayName.safeParse(name).success) {
    throw new APIError('BAD_REQUEST', {
      code: 'INVALID_PASSKEY_NAME',
      message: 'A passkey name is one line of up to 120 characters',
    });
  }
}

/** What the guard reads: the step-up switch and the user rows it checks. */
export interface PasskeyGuardDeps {
  env: Pick<Env, 'TWO_FACTOR_STEP_UP'>;
  db: Database;
}

/**
 * The rules around adding a passkey: `POST /passkey/confirm-password` (the password typed again),
 * and checks in front of Better Auth's two registration paths. Listed after `passkey()`.
 */
export function passkeyGuard({ env, db }: PasskeyGuardDeps): BetterAuthPlugin {
  return {
    id: 'knoqra-passkey-guard',
    endpoints: {
      confirmPasskeyPassword: createAuthEndpoint(
        CONFIRM_PATH,
        {
          method: 'POST',
          body: z.object({ password: z.string() }),
          use: [sensitiveSessionMiddleware],
        },
        async (ctx) => {
          const current = ctx.context.session as unknown as SignedIn;
          assertTwoFactorSignIn(current);
          // While TWO_FACTOR_STEP_UP is on and the account has two-factor on: a door opened for
          // adding a passkey, on this session, by the client that typed the code (auth/step-up.ts),
          // used up here. Before the password is checked, as at the two-factor changes, so this
          // answer says nothing about it. The registration paths need the password door this
          // opens, so they need no token of their own.
          const withCode = twoFactorStepUpOn(env) && (await twoFactorActive(db, current.user.id));
          if (withCode) {
            // Better Auth's registration paths refuse a session signed in over a day ago. Without
            // a token the Desk is about to ask for a code: refuse now unless there is time for the
            // code and the door, so no code is spent for nothing. With a token the code is spent
            // already and the step-up left time for the door, so refuse only what Better Auth
            // would refuse anyway, before the token is used up.
            const token = ctx.headers?.get(STEP_UP_HEADER) ?? null;
            const margin = token ? 0 : PASSKEY_CODE_MARGIN_SECONDS;
            const freshAge = ctx.context.sessionConfig.freshAge;
            if (passkeyTooLate(current.session.createdAt, freshAge, margin)) throw notFresh();
            const opened = await consumeStepUp(db, {
              action: 'add-passkey',
              sessionId: current.session.id,
              userId: current.user.id,
              token,
            });
            if (!opened) throw codeRequired();
          }
          const { password } = ctx.body;
          if (password.length > ctx.context.password.config.maxPasswordLength) {
            throw invalidPassword();
          }
          const account = await ctx.context.internalAdapter.findCredentialAccount(current.user.id);
          if (!account?.password) {
            // Hash anyway, so the answer takes as long as a wrong password does.
            await ctx.context.password.hash(password);
            throw invalidPassword();
          }
          if (!(await ctx.context.password.verify({ hash: account.password, password }))) {
            throw invalidPassword();
          }
          const identifier = confirmationId(current.session.id);
          let value = current.user.id;
          if (withCode) {
            // Tie the door to this browser: the registration paths also want this cookie.
            const browser = randomToken();
            value = `${current.user.id}:${await sha256(browser)}`;
            const cookie = ctx.context.createAuthCookie(PASSKEY_ADD_COOKIE);
            await ctx.setSignedCookie(cookie.name, browser, ctx.context.secret, {
              ...cookie.attributes,
              maxAge: PASSKEY_CONFIRM_SECONDS,
            });
          }
          await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
          await ctx.context.internalAdapter.createVerificationValue({
            identifier,
            value,
            expiresAt: new Date(Date.now() + PASSKEY_CONFIRM_SECONDS * 1000),
          });
          return ctx.json({ status: true });
        },
      ),
    },
    hooks: {
      before: [
        {
          matcher: (context) =>
            context.path === REGISTER_OPTIONS_PATH || context.path === REGISTER_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const current = (await getSessionFromCtx(ctx)) as unknown as SignedIn | null;
            // Signed out: Better Auth's own session check answers 401.
            if (!current) return;
            assertTwoFactorSignIn(current);
            const identifier = confirmationId(current.session.id);
            const userId = current.user.id;
            // The value the live door for this session must hold for this request, or null.
            const doorValue = async (): Promise<string | null> => {
              const open = await ctx.context.internalAdapter.findVerificationValue(identifier);
              if (!open || new Date(open.expiresAt).getTime() <= Date.now()) return null;
              if (open.value === userId) {
                // Opened with the password alone: enough unless a code is wanted now.
                if (twoFactorStepUpOn(env) && (await twoFactorActive(db, userId))) return null;
                return open.value;
              }
              // Opened with a code: only for the browser that typed it.
              if (!open.value.startsWith(`${userId}:`)) return null;
              const cookie = ctx.context.createAuthCookie(PASSKEY_ADD_COOKIE);
              const browser = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
              if (!browser) return null;
              return open.value === `${userId}:${await sha256(browser)}` ? open.value : null;
            };
            if (ctx.path === REGISTER_PATH) {
              const body = ctx.body as { createSession?: unknown; name?: unknown } | undefined;
              // Adding a passkey never signs in another session.
              if (body?.createSession === true) {
                throw new APIError('BAD_REQUEST', {
                  code: 'PASSKEY_CREATE_SESSION_REFUSED',
                  message: 'Adding a passkey does not sign in again',
                });
              }
              assertPasskeyName(body?.name);
              // Checked before it is used up, so a request the door is not for cannot spend it.
              const expected = await doorValue();
              if (!expected) throw passwordRequired();
              // Used up here, whether or not the device's answer then checks out.
              const used = await ctx.context.internalAdapter.consumeVerificationValue(identifier);
              if (used?.value !== expected) throw passwordRequired();
              return;
            }
            if (!(await doorValue())) throw passwordRequired();
          }),
        },
      ],
    },
  };
}
