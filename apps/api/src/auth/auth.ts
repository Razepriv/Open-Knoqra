import { expo } from '@better-auth/expo';
import { passkey } from '@better-auth/passkey';
import type { Database } from '@knoqra/db';
import * as schema from '@knoqra/db/schema';
import { type BetterAuthPlugin, betterAuth, type GenericEndpointContext } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { organization, twoFactor } from 'better-auth/plugins';
import { deleteTwoFactorOn } from '../account/second-factor';
import {
  holdNewsletterOptIn,
  saveNewsletterChoice,
  saveTermsAcceptance,
} from '../email/newsletter';
import {
  confirmEmailEmail,
  passwordResetEmail,
  type TwoFactorChange,
  twoFactorChangedEmail,
} from '../email/templates';
import { emailContext } from '../email/welcome';
import type { Env } from '../env';
import type { SignUpInvite } from '../extensions';
import { type EmailSender, emailSenderFor, reachesInbox } from '../lib/email';
import { logger } from '../lib/logger';
import {
  AUTH_BASE_PATH,
  AUTH_MAIL_PATHS,
  LIMITED_MESSAGE,
  RETRY_AFTER_SECONDS,
  recipientAllowed,
  TWO_FACTOR_LOCK_SECONDS,
  TWO_FACTOR_MAX_FAILED_CODES,
} from '../lib/rate-limit';
import { closeSessionSockets, closeUserSockets } from '../lib/realtime';
import { canManage } from '../lib/roles';
import { DisplayName } from '../lib/schemas';
import { dropUnapprovedTokens, revokeAgentAccess } from './agent-access';
import { AUTH_LOGGER } from './auth-logger';
import {
  afterEmailConfirmed,
  CONFIRM_LINK_HOURS,
  confirmationPageLink,
  confirmEmailByReset,
  holdWelcomeEmail,
  isNewAccount,
} from './email-confirmed';
import { mcpOAuthPlugins } from './mcp-oauth';
import {
  BLOCKED_PASSKEY_PATHS,
  needsTwoFactorSignIn,
  passkeyGuard,
  passkeyOptions,
} from './passkeys';
import { resetPageLink } from './reset-link';
import { SESSION_EXPIRES_IN_SECONDS } from './session-lifetime';
import { recordSignUpAttribution, signUpAttribution } from './sign-up-attribution';
import {
  consumeStepUp,
  forgetTrustedDevices,
  rememberBackupSignIn,
  rememberTotpCode,
  STEP_UP_GATED_PATHS,
  STEP_UP_HEADER,
  TWO_FACTOR_CODE_REQUIRED,
  twoFactorActive,
  twoFactorStepUpOn,
} from './step-up';
import {
  canReturnToLastWorkspace,
  ensurePersonalWorkspace,
  initialOrganizationId,
  membershipOrgIds,
  pointNewSessions,
} from './workspace';

/**
 * Organization-plugin endpoints that stay reachable: the Desk reads and switches the user's own
 * workspace. Everything else is blocked (M0: one personal workspace per user, no invitations,
 * no member or role management over the public auth API).
 */
const ALLOWED_ORG_PATHS = [
  '/organization/set-active',
  '/organization/get-full-organization',
  '/organization/list',
] as const;

const ORGANIZATION_PLUGIN_PATHS = [
  '/organization/accept-invitation',
  '/organization/add-team-member',
  '/organization/cancel-invitation',
  '/organization/check-slug',
  '/organization/create',
  '/organization/create-role',
  '/organization/create-team',
  '/organization/delete',
  '/organization/delete-role',
  '/organization/get-active-member',
  '/organization/get-active-member-role',
  '/organization/get-full-organization',
  '/organization/get-invitation',
  '/organization/get-organization',
  '/organization/get-role',
  '/organization/has-permission',
  '/organization/invite-member',
  '/organization/leave',
  '/organization/list',
  '/organization/list-invitations',
  '/organization/list-members',
  '/organization/list-roles',
  '/organization/list-team-members',
  '/organization/list-teams',
  '/organization/list-user-invitations',
  '/organization/list-user-teams',
  '/organization/reject-invitation',
  '/organization/remove-member',
  '/organization/remove-team',
  '/organization/remove-team-member',
  '/organization/set-active',
  '/organization/set-active-team',
  '/organization/update',
  '/organization/update-member-role',
  '/organization/update-role',
  '/organization/update-team',
] as const;

const allowedOrgPaths: readonly string[] = ALLOWED_ORG_PATHS;

/** Organization-plugin paths that are blocked. The drift test checks this list against the plugin. */
export const BLOCKED_ORGANIZATION_PATHS: readonly string[] = ORGANIZATION_PLUGIN_PATHS.filter(
  (path) => !allowedOrgPaths.includes(path),
);

/**
 * Core Better Auth paths that are blocked. `/update-user` accepts any `name`: the Desk changes
 * the display name through `PATCH /api/v1/me`, which validates it. Accounts are deleted through
 * `DELETE /api/v1/me` (account/delete-account.ts), which closes or leaves the user's workspaces in
 * one transaction; Better Auth's own delete (not enabled here) would only remove the user row.
 */
const BLOCKED_USER_PATHS = ['/update-user', '/delete-user', '/delete-user/callback'] as const;

/**
 * Two-factor paths that are blocked. `/two-factor/get-totp-uri` gave back the authenticator secret
 * to a session and the password, which is all a session thief needs to make codes from then on.
 * Nothing calls it: the Desk shows the secret once, from the answer that turns two-factor on, and
 * no app build has two-factor settings.
 */
export const BLOCKED_TWO_FACTOR_PATHS = ['/two-factor/get-totp-uri'] as const;

/** Enforced through Better Auth's `disabledPaths` (answers 404 for any HTTP method). */
export const BLOCKED_AUTH_PATHS: readonly string[] = [
  ...BLOCKED_ORGANIZATION_PATHS,
  ...BLOCKED_USER_PATHS,
  ...BLOCKED_PASSKEY_PATHS,
  ...BLOCKED_TWO_FACTOR_PATHS,
];

/**
 * Better Auth paths that create a session only once a second factor was checked in the same
 * request: the sign-in step after the password, and the first code that turns two-factor on.
 */
const TWO_FACTOR_VERIFY_PATHS: readonly string[] = [
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/two-factor/verify-otp',
];

/**
 * Better Auth paths that can turn two-factor on for the signed-in user: the setup itself, and the
 * first code, which finishes it. Each waits for a confirmed email address (hooks.before).
 */
const TWO_FACTOR_SETUP_PATHS: readonly string[] = [
  '/two-factor/enable',
  ...TWO_FACTOR_VERIFY_PATHS,
];

/**
 * True when a request on `path` from this signed-in user would turn two-factor on without a
 * confirmed address. Enabling always would. A verify path would only finish a setup, which Better
 * Auth does for a session whose user has two-factor off: such a setup may have begun before setup
 * waited for a confirmed address. With two-factor already on, a verify path only checks a code.
 * The sign-in code step has no session yet and is never refused here.
 */
function twoFactorSetupNeedsConfirmedEmail(
  path: string | undefined,
  user: { emailVerified: boolean; twoFactorEnabled?: boolean | null } | null | undefined,
): boolean {
  if (!path || !TWO_FACTOR_SETUP_PATHS.includes(path) || !user || user.emailVerified) return false;
  return path === '/two-factor/enable' || user.twoFactorEnabled !== true;
}

/** Better Auth's read of the active workspace, with its members and open invitations. */
const FULL_ORGANIZATION_PATH = '/organization/get-full-organization';

interface FullOrganization {
  members?: { userId?: unknown; role?: unknown }[];
  invitations?: unknown[];
}

/**
 * The workspace as `get-full-organization` may show it to the signed-in user, or null to leave
 * Better Auth's answer as it is. The team list (names, emails, roles) and the open invitations
 * are for owners and admins, as on GET /api/v1/team/members: anyone else sees only their own
 * member row.
 */
export function fullOrganizationFor(
  returned: unknown,
  userId: string | undefined,
): (FullOrganization & Record<string, unknown>) | null {
  if (!returned || typeof returned !== 'object' || returned instanceof Response) return null;
  if (returned instanceof Error) return null;
  const org = returned as FullOrganization & Record<string, unknown>;
  if (!Array.isArray(org.members)) return null;
  const own = org.members.filter((m) => m.userId === userId);
  const role = own[0]?.role;
  if (typeof role === 'string' && canManage(role)) return null;
  return { ...org, members: own, invitations: [] };
}

/**
 * Better Auth paths that replace a live second factor (fresh backup codes) or turn it off. With
 * two-factor on, each needs a session whose sign-in passed it: the password and a session from
 * before two-factor was turned on must never be a way to a two-factor sign-in (hooks.before;
 * passkeys.ts holds adding a passkey to the same rule). While TWO_FACTOR_STEP_UP is on, each also
 * needs a code typed for that change (auth/step-up.ts). Reading the secret back is blocked
 * outright (BLOCKED_TWO_FACTOR_PATHS).
 */
export const TWO_FACTOR_SECRET_PATHS: readonly string[] = [
  '/two-factor/generate-backup-codes',
  '/two-factor/disable',
];

/** The code the Desk maps to "sign in again with your code" (apps/web/src/lib/auth-errors.ts). */
export const TWO_FACTOR_SIGN_IN_REQUIRED = 'TWO_FACTOR_SIGN_IN_REQUIRED';

/** A code check refused because two-factor is already on for the signed-in user. */
export const TWO_FACTOR_ALREADY_ON = 'TWO_FACTOR_ALREADY_ON';

/**
 * True when a request on `path` would only check a code for a signed-in user whose two-factor is
 * already on. With a session, the verify paths finish turning two-factor on; once it is on, they
 * would only answer whether a code is right, which Better Auth neither counts toward the lock nor
 * holds back while the codes are locked, so a session could guess codes for the checks that do
 * count (account deletion and the two-factor step-up, `account/second-factor.ts`). Only requests
 * over HTTP are refused: those checks call the same endpoints from the server. Refused only while
 * one of them is on (`deleteTwoFactorOn`, `twoFactorStepUpOn`).
 */
export function codeCheckOnly(
  path: string | undefined,
  user: { twoFactorEnabled?: boolean | null } | null | undefined,
): boolean {
  if (!path || !TWO_FACTOR_VERIFY_PATHS.includes(path)) return false;
  return user?.twoFactorEnabled === true;
}

/**
 * Better Auth paths whose new session passed a second factor: a two-factor code or backup code, or
 * a passkey, which always checks the person on the device (Face ID, a fingerprint or the device
 * PIN) and is bound to this site (auth/passkeys.ts says why that counts, and how adding one is
 * kept from being an easier way to such a session).
 */
const SECOND_FACTOR_SIGN_IN_PATHS: readonly string[] = [
  ...TWO_FACTOR_VERIFY_PATHS,
  '/passkey/verify-authentication',
];

/**
 * When a session being created passed two-factor: now on a second-factor path, otherwise null.
 * Null also replaces the value Better Auth copies from the old session when it swaps one (turning
 * two-factor off, for example), so a session never carries another sign-in's second factor.
 */
export function twoFactorVerifiedAtFor(path: string | undefined, now = new Date()): Date | null {
  return path !== undefined && SECOND_FACTOR_SIGN_IN_PATHS.includes(path) ? now : null;
}

/**
 * Marks a password sign-in that Better Auth let through on a device trusted after an earlier code
 * ("Trust this device for 30 days"). The two-factor plugin's hook runs first: while a code is
 * still due it deletes the new session and clears `newSession`, so a session still here for an
 * account with two-factor on was signed in on a trusted device. Listed after `twoFactor()`, since
 * plugin hooks run in plugin order.
 */
export function trustedDeviceSignIns(): BetterAuthPlugin {
  return {
    id: 'knoqra-trusted-device-sign-in',
    hooks: {
      after: [
        {
          matcher: (context) => context.path === '/sign-in/email',
          handler: createAuthMiddleware(async (ctx) => {
            const signedIn = ctx.context.newSession;
            if (!signedIn) return;
            const { twoFactorEnabled } = signedIn.user as { twoFactorEnabled?: boolean | null };
            if (twoFactorEnabled !== true) return;
            await ctx.context.internalAdapter.updateSession(signedIn.session.token, {
              twoFactorVerifiedAt: new Date(),
            });
          }),
        },
      ],
    },
  };
}

/**
 * Validates a display name Better Auth is about to write, so its endpoints follow the API's text
 * rules (the same `DisplayName` as `PATCH /api/v1/me`): a NUL byte would otherwise reach Postgres
 * (a 500), a long name would break the `Me` contract and a line break would start a line of its
 * own in an email. Answers 400 and returns the trimmed name.
 */
function checkedDisplayName(name: unknown): string {
  const parsed = DisplayName.safeParse(name);
  if (!parsed.success) {
    throw new APIError('BAD_REQUEST', {
      message: 'Name must be 1 to 120 characters without control characters',
    });
  }
  return parsed.data;
}

/**
 * Error code of a sign-up that lacks the explicit consent tick for the terms and the privacy
 * policy. The Desk maps it to its own copy (apps/web/src/lib/auth-errors.ts).
 */
export const TERMS_NOT_ACCEPTED = 'TERMS_NOT_ACCEPTED';

/**
 * The per-recipient mail limit (lib/rate-limit.ts) of a route that emails the address in its body.
 * Throws a 429, which `authLimitedShape` turns into the `rate_limited` envelope every limit answers
 * with. A body without a string `email` is left to Better Auth's own validation, which refuses it.
 */
async function limitRecipient(env: Env, path: string, body: unknown): Promise<void> {
  if (!AUTH_MAIL_PATHS.includes(path)) return;
  const email = (body as { email?: unknown } | undefined)?.email;
  if (typeof email !== 'string') return;
  if (await recipientAllowed(env, email, `${AUTH_BASE_PATH}${path}`)) return;
  throw new APIError(
    'TOO_MANY_REQUESTS',
    { code: 'RATE_LIMITED', message: LIMITED_MESSAGE },
    { 'Retry-After': RETRY_AFTER_SECONDS },
  );
}

/** Shared with the drift test so production routes stay covered by BLOCKED_ORGANIZATION_PATHS. */
export const ORGANIZATION_OPTIONS = { allowUserToCreateOrganization: false } as const;

/** An invitation token's shape; the extension that owns invitations decides whether it is live. */
const INVITE_TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The `inviteToken` a `/sign-up/email` request carries (an extra body field Better Auth ignores,
 * like `acceptTerms`), or null for any other request.
 */
export function signUpInviteToken(
  ctx: { path?: string; body?: unknown } | null | undefined,
): string | null {
  if (ctx?.path !== '/sign-up/email') return null;
  const token = (ctx.body as { inviteToken?: unknown } | null | undefined)?.inviteToken;
  return typeof token === 'string' && INVITE_TOKEN_SHAPE.test(token) ? token : null;
}

/**
 * Asks each extension to accept a sign-up's invitation; the first workspace joined wins. Null when
 * none did. An extension error is logged and read as null, so the sign-up still ends with a
 * personal workspace.
 */
export async function joinByInvite(
  env: Pick<Env, 'EXTENSIONS'>,
  db: Database,
  signUp: SignUpInvite,
): Promise<string | null> {
  for (const extension of env.EXTENSIONS ?? []) {
    if (!extension.acceptSignUpInvite) continue;
    try {
      const orgId = await extension.acceptSignUpInvite(db, signUp);
      if (orgId) return orgId;
    } catch (error) {
      logger.error('auth.invite_sign_up_failed', {
        userId: signUp.userId,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }
  return null;
}

/** Custom URL scheme registered by the KNOQRA mobile app (its sign-in origin). */
const MOBILE_APP_ORIGINS = ['knoqra://', 'knoqra://*'] as const;

/**
 * Expo Go and dev-client origins. Development only: `exp://` is a LAN address, so trusting it in a
 * deployed environment would let any local-network page act as a trusted origin. Better Auth
 * matches custom schemes by scheme (and authority when the pattern has one), `**` crosses
 * `/`, and an all-digit wildcard host only admits an IPv4 address.
 */
const EXPO_DEV_ORIGINS = ['exp://', 'exp://**', 'exp://192.168.*.*:*/**'] as const;

const LOCAL_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** True when the configured web origin is a local development address. */
function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    return LOCAL_HOSTNAMES.includes(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Origins allowed to call the auth API: the web app, the mobile scheme, and Expo only in local
 * development. The top-level wrangler vars say APP_ENV=development, so a bare `wrangler deploy`
 * would otherwise trust exp://: it also requires BETTER_AUTH_URL to be a localhost address.
 */
export function trustedOriginsFor(env: Pick<Env, 'BETTER_AUTH_URL' | 'APP_ENV'>): string[] {
  const localDev = env.APP_ENV === 'development' && isLocalBaseUrl(env.BETTER_AUTH_URL);
  return [env.BETTER_AUTH_URL, ...MOBILE_APP_ORIGINS, ...(localDev ? EXPO_DEV_ORIGINS : [])];
}

/**
 * True when `target` leads to the Desk: a path, or an absolute URL on the origin of `authBaseUrl`
 * (Better Auth's base URL, which is the Desk's). It is resolved exactly as Better Auth builds its
 * redirect (`new URL(target, baseURL)`), so a value that only looks like a Desk path, such as
 * `//host` or `/\host`, resolves to its real origin and fails.
 */
export function isDeskRedirect(target: string, authBaseUrl: string): boolean {
  try {
    const desk = new URL(authBaseUrl);
    const resolved = new URL(target, desk);
    return (
      (resolved.protocol === 'https:' || resolved.protocol === 'http:') &&
      resolved.origin === desk.origin
    );
  } catch {
    return false;
  }
}

/**
 * Where Better Auth reads the page a password reset link opens: the reset request's `redirectTo`,
 * then the `callbackURL` of its own link (`/reset-password/<token>`), which answers with a redirect
 * to that page with the live reset token appended. The email no longer carries that link
 * (resetPageLink), but links emailed before still reach it until they expire, and anyone can call
 * it with a token they hold.
 */
const RESET_REDIRECTS: Record<string, { field: 'redirectTo' | 'callbackURL'; code: string }> = {
  '/request-password-reset': { field: 'redirectTo', code: 'INVALID_REDIRECT_URL' },
  '/reset-password/:token': { field: 'callbackURL', code: 'INVALID_CALLBACK_URL' },
};

/**
 * A reset token may only reach the Desk's reset page. Better Auth checks these targets against the
 * trusted origins, but that list holds the whole `knoqra://` scheme for the mobile app's Origin
 * header, and any installed app can claim a custom scheme. The mobile app sends the Desk's page
 * too (`EXPO_PUBLIC_WEB_URL`), so nothing needs the scheme here. Answers 403 with Better Auth's own
 * code; an absent or empty target passes (Better Auth then redirects to its own error page).
 */
function assertResetRedirect(ctx: {
  path?: string;
  body?: unknown;
  query?: unknown;
  context: { baseURL: string };
}): void {
  const rule = ctx.path ? RESET_REDIRECTS[ctx.path] : undefined;
  if (!rule) return;
  const source = (rule.field === 'redirectTo' ? ctx.body : ctx.query) as
    | Record<string, unknown>
    | undefined;
  const value = source?.[rule.field];
  const targets = Array.isArray(value) ? value : [value];
  for (const target of targets) {
    // Not a string: Better Auth's own body and query validation answers 400.
    if (typeof target !== 'string' || target === '') continue;
    if (!isDeskRedirect(target, ctx.context.baseURL)) {
      throw new APIError('FORBIDDEN', {
        code: rule.code,
        message: rule.field === 'redirectTo' ? 'Invalid redirectURL' : 'Invalid callbackURL',
      });
    }
  }
}

/**
 * The `@better-auth/expo` plugin trusts `exp://` by itself when `process.env.NODE_ENV` is
 * `development`, bypassing `trustedOriginsFor`. That is only acceptable on a local base URL in a
 * non-deployed environment: staging and production, or any non-local `BETTER_AUTH_URL` (a bare
 * `wrangler deploy` ships APP_ENV=development), throw. `createAuth` runs per request, so a
 * misconfigured deploy fails every auth call with a 500 (fail closed) instead of trusting LAN
 * origins.
 */
export function assertSafeAuthConfig(
  env: Pick<Env, 'APP_ENV' | 'BETTER_AUTH_URL'>,
  nodeEnv: string | undefined,
): void {
  if (nodeEnv !== 'development') return;
  const deployedEnv = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
  if (deployedEnv || !isLocalBaseUrl(env.BETTER_AUTH_URL)) {
    throw new Error(
      `Auth misconfiguration: NODE_ENV=development with APP_ENV=${env.APP_ENV} and a non-local BETTER_AUTH_URL (or a deployed APP_ENV) makes @better-auth/expo trust exp:// origins. Build and run deployed environments with NODE_ENV=production.`,
    );
  }
}

/**
 * Better Auth paths that end every session of the user at once, and start none: their sockets are
 * closed for the whole user (`closeUserSockets`). Better Auth runs the session delete hook only for
 * the first 100 rows it reads, and expired rows are never removed, so a hook per row could miss a
 * live session. A password change that signs the other sessions out is not here: it creates a new
 * session in the same request, which a user-wide close could catch.
 */
const USER_WIDE_END_PATHS: readonly string[] = ['/reset-password', '/revoke-sessions'];

/** Requests on a `USER_WIDE_END_PATHS` path whose user-wide close already ran. */
const userWideEnded = new WeakSet<object>();

/** The workspaces a user's sessions could have opened sockets in: their own, plus `active`. */
async function socketWorkspaces(db: Database, userId: string, active: unknown): Promise<string[]> {
  const orgIds = typeof active === 'string' ? [active] : [];
  try {
    orgIds.push(...(await membershipOrgIds(db, userId)));
  } catch (error) {
    logger.error('auth.session_sockets_lookup_failed', {
      userId,
      error: error instanceof Error ? error : 'unknown',
    });
  }
  return orgIds;
}

/**
 * Closes the realtime sockets of a session that has just ended, in every workspace it could have
 * opened one in, and has those workspaces refuse it from now on. On a path that ends all of the
 * user's sessions, the first deleted row closes every session of the user instead. Skips a session
 * that cannot have sockets: one created in this same request (the first step of a two-factor
 * sign-in deletes the session it just made, before any client held it) and one already expired
 * (the realtime object neither sends to nor accepts it). Never throws, so ending a session never
 * fails because of it.
 */
async function endSessionSockets(
  env: Env,
  db: Database,
  ended: { id: string; userId: string; expiresAt: Date; activeOrganizationId?: unknown },
  context: GenericEndpointContext | null,
): Promise<void> {
  if (context?.context.newSession?.session.id === ended.id) return;
  if (context && USER_WIDE_END_PATHS.includes(context.path ?? '')) {
    if (userWideEnded.has(context)) return;
    userWideEnded.add(context);
    // Better Auth deleted every session row of the user before running this hook.
    const orgIds = await socketWorkspaces(db, ended.userId, ended.activeOrganizationId);
    await closeUserSockets(env, orgIds, ended.userId, Date.now());
    return;
  }
  const expiresAt = new Date(ended.expiresAt).getTime();
  if (!(expiresAt > Date.now())) return;
  const orgIds = await socketWorkspaces(db, ended.userId, ended.activeOrganizationId);
  await closeSessionSockets(env, orgIds, ended.id, expiresAt);
}

/**
 * The core plugins, then every extension's (`authPlugins` in extensions.ts), in extension order.
 * The extensions' endpoints are reached over HTTP only, so the result keeps the core plugins' type
 * and `Auth` stays the same in every edition.
 */
function withExtensionPlugins<const T extends BetterAuthPlugin[]>(
  env: Env,
  db: Database,
  core: T,
): T {
  const extra = (env.EXTENSIONS ?? []).flatMap((extension) => [
    ...(extension.authPlugins?.(env, db) ?? []),
  ]);
  return (extra.length === 0 ? core : [...core, ...extra]) as T;
}

/** What the step-up gate let through, for the after hook (keyed by the request). */
interface SteppedUp {
  userId: string;
  email: string;
  change: TwoFactorChange;
}

/**
 * Changes the gate let through, by request: the after hook reads them back to clean up and send
 * the notice once Better Auth has made the change. A request object, never a user value, is the key.
 */
const steppedUp = new WeakMap<object, SteppedUp>();

/** Better Auth's path that saves a passkey the device just made (auth/passkeys.ts). */
const PASSKEY_REGISTER_PATH = '/passkey/verify-registration';

/** True when Better Auth saved the passkey: it answers with the new passkey's row. */
function passkeySaved(returned: unknown): boolean {
  if (!returned || typeof returned !== 'object') return false;
  if (returned instanceof Error || returned instanceof Response) return false;
  return typeof (returned as { id?: unknown }).id === 'string';
}

/** True when Better Auth answered the endpoint with success (`{ status: true, ... }`). */
function changeSucceeded(returned: unknown): boolean {
  if (!returned || typeof returned !== 'object') return false;
  if (returned instanceof Error || returned instanceof Response) return false;
  return (returned as { status?: unknown }).status === true;
}

/** The user whose password `/change-password` just changed, or null when it refused. */
function passwordChangedFor(returned: unknown): string | null {
  if (!returned || typeof returned !== 'object') return null;
  if (returned instanceof Error || returned instanceof Response) return null;
  const id = (returned as { user?: { id?: unknown } }).user?.id;
  return typeof id === 'string' ? id : null;
}

export interface AuthDeps {
  email?: EmailSender;
  /**
   * Runs a promise after the response (the request's `executionCtx.waitUntil`). Reset mail goes
   * through it so the response time does not reveal whether the address has an account.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * Better Auth for one request. Built per request because Worker bindings (secret, base URL,
 * database handle) are only available per request.
 */
export function createAuth(env: Env, db: Database, deps: AuthDeps = {}) {
  assertSafeAuthConfig(env, globalThis.process?.env?.NODE_ENV);
  const email = deps.email ?? emailSenderFor(env);
  const deployed = env.APP_ENV === 'production' || env.APP_ENV === 'staging';
  const background = deps.waitUntil ?? ((promise: Promise<unknown>) => void promise);
  // Where mail does not reach inboxes (local development, or a self-hosted deployment without
  // Resend) nobody could open a confirmation link, nor a reset link that would take an address
  // back, so two-factor does not wait for a confirmed address there.
  const confirmationsDeliverable = reachesInbox(email);
  return betterAuth({
    appName: 'KNOQRA',
    basePath: '/api/auth',
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    // First-party cookies: the web app proxies /api/* on its own origin.
    trustedOrigins: trustedOriginsFor(env),
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        organization: schema.organization,
        member: schema.member,
        invitation: schema.invitation,
        twoFactor: schema.twoFactor,
        passkey: schema.passkey,
        jwks: schema.jwks,
        oauthClient: schema.oauthClient,
        oauthResource: schema.oauthResource,
        oauthClientResource: schema.oauthClientResource,
        oauthRefreshToken: schema.oauthRefreshToken,
        oauthAccessToken: schema.oauthAccessToken,
        oauthConsent: schema.oauthConsent,
        oauthClientAssertion: schema.oauthClientAssertion,
      },
    }),
    emailAndPassword: {
      enabled: true,
      // The mobile app mirrors this minimum in its sign-up form; change both together.
      minPasswordLength: 12,
      // A reset usually follows a lost or stolen password: sign out every other session with it.
      revokeSessionsOnPasswordReset: true,
      // The email links to the Desk's reset page with the token in the fragment (resetPageLink),
      // never to Better Auth's GET link, which carries it in a request URL.
      sendResetPassword: async ({ user, token }) => {
        const url = resetPageLink(env.BETTER_AUTH_URL, token);
        const message = passwordResetEmail(emailContext(env), { email: user.email, url });
        await email.send({ to: user.email, ...message });
      },
      // The reset link only reached the address's inbox, so a finished reset proves the address.
      // With revokeSessionsOnPasswordReset this hands an account someone else created on the
      // address to its owner, who can then turn on two-factor. A newsletter opt-in still waiting
      // for the address is dropped, not passed on (confirmEmailByReset).
      // An AI agent approved before the reset loses its access with the sessions: whoever had the
      // old password could have approved one. A failure here is not swallowed.
      onPasswordReset: async ({ user }) => {
        await revokeAgentAccess(db, user.id);
        if (user.emailVerified) return;
        try {
          await confirmEmailByReset(db, user.id);
        } catch (error) {
          logger.error('auth.reset_confirm_failed', {
            userId: user.id,
            error: error instanceof Error ? error.message : 'unknown',
          });
        }
      },
    },
    // Sign-up mails a link to confirm the address but does not wait for it: the Desk and the app
    // work at once. That first email carries fixed words only; the welcome email (with the name
    // and workspace name the person typed) and the mailing list wait for the address to be
    // confirmed. Two-factor waits for it too (hooks.before), so whoever signed up with someone
    // else's address cannot lock the owner out of the reset that takes it back. The link opens a
    // Desk page that confirms only when its button is pressed (confirmationPageLink).
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: false,
      expiresIn: CONFIRM_LINK_HOURS * 60 * 60,
      sendVerificationEmail: async ({ user, token }) => {
        const message = confirmEmailEmail(emailContext(env), {
          email: user.email,
          url: confirmationPageLink(env.BETTER_AUTH_URL, token),
          hours: CONFIRM_LINK_HOURS,
          newAccount: isNewAccount(user.createdAt),
        });
        await email.send({ to: user.email, ...message });
      },
      afterEmailVerification: async (user) => {
        await afterEmailConfirmed(env, db, email, user, background);
      },
    },
    // An edition's own plugins come after these (withExtensionPlugins), so two-factor is set up
    // before any of them runs.
    plugins: withExtensionPlugins(env, db, [
      // M0: one personal workspace per user, created server-side by the hooks below (direct
      // Drizzle inserts, which this option does not gate). Users cannot create more.
      organization({ ...ORGANIZATION_OPTIONS }),
      // Ten wrong codes in a row lock the account's codes for TWO_FACTOR_LOCK_SECONDS. The same
      // constant sets the wait in the 429 the API answers then (authLimitedShape). Account
      // deletion counts its wrong codes to the same lock (account/second-factor.ts).
      twoFactor({
        issuer: 'KNOQRA',
        accountLockout: {
          durationSeconds: TWO_FACTOR_LOCK_SECONDS,
          maxFailedAttempts: TWO_FACTOR_MAX_FAILED_CODES,
        },
      }),
      trustedDeviceSignIns(),
      // Passkeys (M9): sign in with Face ID, a fingerprint or the device PIN. Adding one needs the
      // password again, and a two-factor sign-in when two-factor is on (auth/passkeys.ts).
      passkey(passkeyOptions(env)),
      passkeyGuard({ env, db }),
      // Mobile sign-in: lets the Expo client send its app origin. Adds no organization paths.
      expo(),
      // Sign in from an AI agent over MCP (auth/mcp-oauth.ts).
      ...mcpOAuthPlugins(env),
    ]),
    session: {
      // Better Auth's default lifetime, stated so the realtime object can rely on it.
      expiresIn: SESSION_EXPIRES_IN_SECONDS,
      additionalFields: {
        // When this session's sign-in passed two-factor, or null (packages/db/src/schema/auth.ts).
        // Set only by the server, never from a request body, for routes that need such a sign-in.
        twoFactorVerifiedAt: { type: 'date', required: false, input: false },
      },
    },
    // The hooks query `db` directly. That is safe only while the Drizzle adapter runs without
    // real transactions (its default): with `transaction: true`, a hook running inside Better
    // Auth's transaction would wait forever for the request's single pooled connection.
    databaseHooks: {
      user: {
        // Better Auth takes an optional profile image (any string, no length bound) at sign-up.
        // KNOQRA never shows one, so it is never stored: a sign-up cannot park data in it.
        create: {
          before: async (user) => ({
            data: { ...user, name: checkedDisplayName(user.name), image: null },
          }),
          after: async (user, ctx) => {
            const inviteToken = signUpInviteToken(ctx);
            const joined = inviteToken
              ? await joinByInvite(env, db, { userId: user.id, email: user.email, inviteToken })
              : null;
            // Where the account came from (first touch), for growth reports; never fails sign-up.
            const attribution = signUpAttribution(ctx);
            if (joined) {
              // Joined by invitation: no personal workspace and no welcome email about one.
              await pointNewSessions(db, user.id, joined);
              await recordSignUpAttribution(env, db, user.id, attribution);
              return;
            }
            await ensurePersonalWorkspace(db, user);
            await recordSignUpAttribution(env, db, user.id, attribution);
            // The welcome waits for the address to be confirmed (afterEmailConfirmed).
            try {
              await holdWelcomeEmail(db, user.id, user.createdAt);
            } catch (error) {
              // The account exists: a lost welcome email must not turn sign-up into an error.
              logger.error('auth.welcome_hold_failed', {
                userId: user.id,
                error: error instanceof Error ? error : 'unknown',
              });
            }
          },
        },
        update: {
          // Better Auth merges what this returns over the update, so an image is overwritten with
          // null rather than left out. Only a write that sets the name is checked; other user
          // updates pass through.
          before: async (user) => {
            const data = user.image === undefined ? user : { ...user, image: null };
            return data.name === undefined
              ? { data }
              : { data: { ...data, name: checkedDisplayName(data.name) } };
          },
        },
      },
      session: {
        create: {
          // Also repairs a user left without any membership: the next sign-in recreates the
          // personal workspace instead of failing every request with no_active_org.
          before: async (newSession, ctx) => {
            const twoFactorVerifiedAt = twoFactorVerifiedAtFor(ctx?.path);
            // A sign-up with an invitation starts with no workspace: `user.create.after` runs
            // later, joins the invited workspace or makes the personal one, and points this
            // session at it.
            if (signUpInviteToken(ctx)) {
              return { data: { ...newSession, activeOrganizationId: null, twoFactorVerifiedAt } };
            }
            const activeOrganizationId = await initialOrganizationId(
              db,
              newSession.userId,
              canReturnToLastWorkspace(
                ctx?.headers ?? ctx?.request?.headers,
                new URL(env.BETTER_AUTH_URL).origin,
              ),
            );
            return { data: { ...newSession, activeOrganizationId, twoFactorVerifiedAt } };
          },
          // Remembers what the two-factor step-up reads (auth/step-up.ts): the authenticator code
          // this sign-in used, so it cannot be typed again at a step-up while it is still valid,
          // and a sign-in with a backup code. Never fails the sign-in.
          after: async (created, ctx) => {
            if (
              ctx?.path !== '/two-factor/verify-totp' &&
              ctx?.path !== '/two-factor/verify-backup-code'
            ) {
              return;
            }
            try {
              if (ctx.path === '/two-factor/verify-totp') {
                const code = (ctx.body as { code?: unknown } | undefined)?.code;
                if (typeof code === 'string') await rememberTotpCode(db, created.userId, code);
              } else {
                await rememberBackupSignIn(db, created.id, created.userId);
              }
            } catch (error) {
              logger.error('auth.step_up_record_failed', {
                userId: created.userId,
                error: error instanceof Error ? error : 'unknown',
              });
            }
          },
        },
        // Every way Better Auth ends a session deletes its row through this hook: sign-out,
        // revoke-session, revoke-sessions, revoke-other-sessions, a password reset or change that
        // signs sessions out, and an expired session found at a session check. Its realtime
        // sockets close at once, so a revoked session stops hearing the workspace's live events.
        delete: {
          after: async (ended, context) => {
            await endSessionSockets(env, db, ended, context);
          },
        },
      },
    },
    hooks: {
      // Two-factor needs a confirmed address. Otherwise whoever signed up with someone else's
      // address could turn it on, and the owner's password reset would still end at a code only
      // the other person has. That covers the first code too, which finishes a setup begun
      // earlier (twoFactorSetupNeedsConfirmedEmail). The Desk mails a fresh link when it gets
      // this answer to turning two-factor on.
      //
      // Sign-up needs the explicit consent tick for the terms and the privacy policy (India's DPDP
      // Act). The Desk's form and the mobile app (from build 3; build 5 is the live store version)
      // send it as an extra body field Better Auth ignores. Without it nothing is created. The
      // message must not contain the word "name": the Desk puts such a 400 on the name field.
      // A password reset link may only open the Desk (assertResetRedirect).
      // Then a reset, a sign-up or a fresh confirmation link takes one from the count of the
      // address it would email.
      before: createAuthMiddleware(async (ctx) => {
        assertResetRedirect(ctx);
        if (confirmationsDeliverable && TWO_FACTOR_SETUP_PATHS.includes(ctx.path)) {
          const current = await getSessionFromCtx(ctx);
          const signedInUser = current?.user as
            | { emailVerified: boolean; twoFactorEnabled?: boolean | null }
            | undefined;
          if (twoFactorSetupNeedsConfirmedEmail(ctx.path, signedInUser)) {
            throw new APIError('FORBIDDEN', {
              code: 'EMAIL_NOT_VERIFIED',
              message: 'Confirm your email address before you turn on two-factor sign-in',
            });
          }
        }
        // Only while account deletion (ACCOUNT_DELETE_TWO_FACTOR) or the two-factor step-up
        // (TWO_FACTOR_STEP_UP) checks codes: both off, there is no locked check to guess around.
        // The sign-in code step has no session, so it never gets here with a user.
        if (
          ctx.request &&
          TWO_FACTOR_VERIFY_PATHS.includes(ctx.path) &&
          (deleteTwoFactorOn(env) || twoFactorStepUpOn(env))
        ) {
          const current = await getSessionFromCtx(ctx);
          const signedInUser = current?.user as { twoFactorEnabled?: boolean | null } | undefined;
          if (codeCheckOnly(ctx.path, signedInUser)) {
            throw new APIError('FORBIDDEN', {
              code: TWO_FACTOR_ALREADY_ON,
              message: 'Two-factor sign-in is already on for this account',
            });
          }
        }
        if (TWO_FACTOR_SECRET_PATHS.includes(ctx.path)) {
          const current = await getSessionFromCtx(ctx);
          if (current && needsTwoFactorSignIn(current)) {
            throw new APIError('FORBIDDEN', {
              code: TWO_FACTOR_SIGN_IN_REQUIRED,
              message: 'Sign out, then sign in again with your two-factor code to make this change',
            });
          }
          // While TWO_FACTOR_STEP_UP is on: a door opened for this change, on this session, by
          // the client that typed the code (auth/step-up.ts), used up here. Before Better Auth
          // checks the password, so this answer says nothing about it. Signed out, Better Auth
          // answers 401; two-factor off or still being set up, it is left alone.
          const action = STEP_UP_GATED_PATHS[ctx.path];
          if (current && action && twoFactorStepUpOn(env)) {
            if (await twoFactorActive(db, current.user.id)) {
              const opened = await consumeStepUp(db, {
                action,
                sessionId: current.session.id,
                userId: current.user.id,
                token: ctx.headers?.get(STEP_UP_HEADER) ?? null,
              });
              if (!opened) {
                throw new APIError('FORBIDDEN', {
                  code: TWO_FACTOR_CODE_REQUIRED,
                  message:
                    'Enter a code from your authenticator app, or a backup code, to make this change',
                });
              }
              const key = ctx.request ?? ctx.headers;
              if (key) {
                steppedUp.set(key, {
                  userId: current.user.id,
                  email: current.user.email,
                  change: action === 'disable' ? 'disabled' : 'backup_codes',
                });
              }
            }
          }
        }
        if (ctx.path === '/sign-up/email') {
          const fields = ctx.body as { acceptTerms?: unknown } | undefined;
          if (fields?.acceptTerms !== true) {
            throw new APIError('BAD_REQUEST', {
              code: TERMS_NOT_ACCEPTED,
              message: 'Accept the terms and the privacy policy to create an account',
            });
          }
        }
        await limitRecipient(env, ctx.path, ctx.body);
      }),
      // After a successful sign-up: record the terms consent and the newsletter choice from the
      // form (extra body fields Better Auth ignores). Nothing goes to the mailing list and no
      // welcome email is sent yet: the opt-in is held back and both wait for the address to be
      // confirmed (afterEmailConfirmed).
      after: createAuthMiddleware(async (ctx) => {
        // A change the step-up gate let through: once two-factor is off, no device stays trusted
        // for when it is turned on again, and the account address hears of either change.
        const stepped = steppedUp.get(ctx.request ?? ctx.headers ?? {});
        if (stepped && STEP_UP_GATED_PATHS[ctx.path] && changeSucceeded(ctx.context.returned)) {
          if (stepped.change === 'disabled') {
            try {
              await forgetTrustedDevices(db, stepped.userId);
            } catch (error) {
              logger.error('auth.trusted_devices_cleanup_failed', {
                userId: stepped.userId,
                error: error instanceof Error ? error : 'unknown',
              });
            }
          }
          const message = twoFactorChangedEmail(emailContext(env), {
            email: stepped.email,
            change: stepped.change,
          });
          background(
            email.send({ to: stepped.email, ...message }).catch((error: unknown) => {
              logger.error('auth.two_factor_notice_failed', {
                userId: stepped.userId,
                error: error instanceof Error ? error : 'unknown',
              });
            }),
          );
          return;
        }
        // A password change that signs the other sessions out ends AI agents' access too, as a
        // password reset does (onPasswordReset).
        if (ctx.path === '/change-password') {
          const { revokeOtherSessions } = (ctx.body ?? {}) as { revokeOtherSessions?: unknown };
          const changedFor = passwordChangedFor(ctx.context.returned);
          if (revokeOtherSessions === true && changedFor) await revokeAgentAccess(db, changedFor);
          return;
        }
        // An app removed in Settings › Connected apps: its tokens go with the approval.
        if (ctx.path === '/oauth2/delete-consent') {
          if (ctx.context.returned instanceof Error) return;
          const current = await getSessionFromCtx(ctx);
          if (current) await dropUnapprovedTokens(db, current.user.id);
          return;
        }
        // A passkey added while TWO_FACTOR_STEP_UP is on, to an account with two-factor on: it went
        // through the step-up (auth/passkeys.ts), and the account address hears of it, since a
        // passkey signs in with two-factor credit. Never fails the request.
        if (
          ctx.path === PASSKEY_REGISTER_PATH &&
          passkeySaved(ctx.context.returned) &&
          twoFactorStepUpOn(env)
        ) {
          try {
            const current = await getSessionFromCtx(ctx);
            if (current && (await twoFactorActive(db, current.user.id))) {
              const message = twoFactorChangedEmail(emailContext(env), {
                email: current.user.email,
                change: 'passkey_added',
              });
              background(
                email.send({ to: current.user.email, ...message }).catch((error: unknown) => {
                  logger.error('auth.passkey_notice_failed', {
                    userId: current.user.id,
                    error: error instanceof Error ? error : 'unknown',
                  });
                }),
              );
            }
          } catch (error) {
            logger.error('auth.passkey_notice_failed', {
              error: error instanceof Error ? error : 'unknown',
            });
          }
          return;
        }
        if (ctx.path === FULL_ORGANIZATION_PATH) {
          const current = await getSessionFromCtx(ctx);
          const trimmed = fullOrganizationFor(ctx.context.returned, current?.user.id);
          return trimmed ? ctx.json(trimmed) : undefined;
        }
        if (ctx.path !== '/sign-up/email') return;
        const created = ctx.context.newSession;
        if (!created) return;
        const { user } = created;
        const fields = ctx.body as { newsletter?: unknown; acceptTerms?: unknown } | undefined;
        // Consent record for the terms and privacy policy: when, and which version. The before hook
        // refused every sign-up without the tick. Logged on its own, so a failure here reads as
        // what it is: an account whose consent record must be repaired.
        if (fields?.acceptTerms === true) {
          try {
            await saveTermsAcceptance(db, user.id);
          } catch (error) {
            // The Error itself, so the logger redacts the query values in its message.
            logger.error('auth.terms_record_failed', {
              userId: user.id,
              error: error instanceof Error ? error : 'unknown',
            });
          }
        }
        if (fields?.newsletter !== true) return;
        try {
          const at = new Date();
          await saveNewsletterChoice(db, user.id, true, at);
          await holdNewsletterOptIn(db, user.id, at);
        } catch (error) {
          // Sign-up already succeeded: a lost opt-in must not turn it into an error.
          logger.error('auth.newsletter_record_failed', {
            userId: user.id,
            error: error instanceof Error ? error : 'unknown',
          });
        }
      }),
    },
    // In-memory limiter: per isolate only. Off in dev and test so suites can sign up freely. Kept
    // as defence in depth: the durable limit is the RL_AUTH Rate Limiting binding (lib/rate-limit.ts).
    rateLimit: { enabled: deployed },
    // `/token` would mint a JWT for a browser session; only the OAuth token endpoint may (mcp-oauth.ts).
    disabledPaths: [...BLOCKED_AUTH_PATHS, '/token'],
    advanced: {
      // Cloudflare overwrites cf-connecting-ip, so clients cannot spoof it; x-forwarded-for they
      // can, which would let them dodge the per-IP rate limits.
      ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
      ...(deps.waitUntil ? { backgroundTasks: { handler: deps.waitUntil } } : {}),
    },
    // Better Auth's own lines go through lib/logger.ts, redacted like every other line: its console
    // logger would print a failed query's bound values (emails, names, session tokens).
    logger: AUTH_LOGGER,
    // An unexpected error leaves auth.handler and reaches the API's error handler, which logs it
    // redacted and answers 500 internal_error. Without this, Better Auth and its router print the
    // raw error to the console. APIErrors (400, 401, 422 and the like) still become responses.
    onAPIError: { throw: true },
    telemetry: { enabled: false },
  });
}

export type Auth = ReturnType<typeof createAuth>;
export type AuthSession = NonNullable<Awaited<ReturnType<Auth['api']['getSession']>>>;
