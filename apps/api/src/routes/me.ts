import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { organization, user, withTenant } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import {
  afterAccountDeleted,
  DeletionPlanChanged,
  deleteAccount,
  deletionPlan,
  newsletterLeaveFor,
  passwordMatches,
  prepareWorkspaceClosures,
} from '../account/delete-account';
import {
  checkSecondFactor,
  DELETE_CODE_HEADER,
  deleteTwoFactorOn,
  noBackupCodesLeft,
} from '../account/second-factor';
import {
  needsTwoFactorSignIn,
  PASSKEY_CODE_MARGIN_SECONDS,
  passkeyTooLate,
} from '../auth/passkeys';
import {
  openStepUp,
  rememberTotpCode,
  STEP_UP_ACTIONS,
  STEP_UP_HEADER,
  STEP_UP_SECONDS,
  signedInWithBackupCode,
  totpCodeUsed,
  twoFactorStepUpOn,
  typedCode,
} from '../auth/step-up';
import { runBackgroundTask } from '../lib/auth-context';
import type { AppEnv } from '../lib/context';
import { emailSenderFor, reachesInbox } from '../lib/email';
import { errorResponse, fail, ok, okEnvelope } from '../lib/envelope';
import { logger } from '../lib/logger';
import { loadPrefs, Prefs } from '../lib/prefs';
import { TWO_FACTOR_LOCK_SECONDS, TWO_FACTOR_LOCKED_MESSAGE } from '../lib/rate-limit';
import { closeUserSockets } from '../lib/realtime';
import { retryOnConflict } from '../lib/retry';
import { DisplayName } from '../lib/schemas';
import { insertUserAudit } from '../lib/user-audit';

const Me = z
  .object({
    user: z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      emailConfirmationNeeded: z.boolean().openapi({
        description:
          'True while the email address is not confirmed and this deployment can mail a link to confirm it (two-factor sign-in waits for it). The Desk then offers a fresh link. False once it is confirmed, and where mail does not reach inboxes.',
      }),
    }),
    organization: z.object({ id: z.string(), name: z.string(), role: z.string() }),
    prefs: Prefs,
  })
  .openapi('Me');

const UpdateProfile = z.object({ name: DisplayName }).openapi('UpdateProfile');

/**
 * Whether the Desk should offer a link to confirm the address: it is not confirmed, and mail from
 * this deployment reaches inboxes. Where it does not (local development, or a self-hosted
 * deployment without Resend) nobody could open the link, and two-factor does not wait for it.
 */
function emailConfirmationNeeded(env: AppEnv['Bindings'], emailVerified: boolean): boolean {
  return !emailVerified && reachesInbox(emailSenderFor(env));
}

const route = createRoute({
  method: 'get',
  path: '/api/v1/me',
  tags: ['account'],
  summary: 'The signed-in user and their active organization',
  security: [{ session: [] }],
  responses: {
    200: {
      description: 'Current user',
      content: { 'application/json': { schema: okEnvelope(Me) } },
    },
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization the user belongs to'),
  },
});

const patchRoute = createRoute({
  method: 'patch',
  path: '/api/v1/me',
  tags: ['account'],
  summary: "Update the signed-in user's display name",
  security: [{ session: [] }],
  request: {
    body: { required: true, content: { 'application/json': { schema: UpdateProfile } } },
  },
  responses: {
    200: {
      description: 'Updated user',
      content: { 'application/json': { schema: okEnvelope(Me) } },
    },
    400: errorResponse('Invalid name'),
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization the user belongs to'),
  },
});

const DeleteAccount = z
  .object({
    password: z.string().min(1).max(1024),
    code: z.string().max(64).optional().openapi({
      description:
        'With two-factor on, while the server asks for it (ACCOUNT_DELETE_TWO_FACTOR): a code from the authenticator app (six digits) or a backup code, checked as at sign-in. A backup code is used up. Ignored otherwise.',
    }),
  })
  .openapi('DeleteAccount');

const AccountDeleted = z.object({ deleted: z.literal(true) }).openapi('AccountDeleted');

/** Account deletion's answers about the two-factor code (`invalid_two_factor_code`). */
const CODE_NEEDED = 'Enter a code from your authenticator app, or a backup code.';
const CODE_NOT_RIGHT = 'That code is not right. Try again, or use a backup code.';
/** The same, to a client that did not say it can ask for the code (`DELETE_CODE_HEADER`). */
const CODE_NEEDED_ELSEWHERE =
  'Deleting this account needs a two-factor code, and this version cannot ask for it. Update the app or reload the page, then try again. You can also delete your account in Settings in the Desk.';

const TwoFactorStepUp = z
  .object({
    action: z.enum(STEP_UP_ACTIONS).openapi({
      description:
        'The one change the token opens: `disable` (turn two-factor off), `generate-backup-codes` (new backup codes), `add-passkey` (`POST /api/auth/passkey/confirm-password`, the first step of adding a passkey) or `admin-reset` (KNOQRA Cloud: a platform admin resetting another account).',
    }),
    password: z.string().min(1).max(1024),
    code: z.string().max(64).optional().openapi({
      description:
        'A code from the authenticator app (six digits) or a backup code, checked as at sign-in. A backup code is used up. Left out only by someone who signed in with their last backup code in the last 15 minutes and now asks for new backup codes.',
    }),
  })
  .openapi('TwoFactorStepUp');

const TwoFactorStepUpOpened = z
  .object({
    token: z.string().openapi({
      description: `Send it as the \`${STEP_UP_HEADER}\` header with the change it opens. It works once, for that change on this session, within \`expiresInSeconds\`.`,
    }),
    expiresInSeconds: z.number().int(),
  })
  .openapi('TwoFactorStepUpOpened');

/** The step-up's answer to an authenticator code that was just accepted (sign-in or a step-up). */
const CODE_REUSED =
  'That code was just used. Wait for the next code in your authenticator app, or use a backup code.';
const NEEDS_TWO_FACTOR_SIGN_IN =
  'Sign out, then sign in again with your two-factor code to make this change.';

const stepUpRoute = createRoute({
  method: 'post',
  path: '/api/v1/me/two-factor/step-up',
  tags: ['account'],
  summary: 'Confirm a two-factor change with the password and a current code',
  description:
    'With two-factor on, turning it off, making new backup codes and adding a passkey need a code typed for that one change while the server asks for it (TWO_FACTOR_STEP_UP): Better Auth then answers 403 `TWO_FACTOR_CODE_REQUIRED`. This checks the password and a code from the authenticator app or a backup code, as at sign-in (the same lock after too many wrong codes), and returns a short-lived token for that change, this session and this client only. The authenticator code used to sign in, or at an earlier step-up, is refused while it is still valid.',
  security: [{ session: [] }],
  request: {
    body: { required: true, content: { 'application/json': { schema: TwoFactorStepUp } } },
  },
  responses: {
    200: {
      description: 'The change may go ahead once, with the token',
      content: { 'application/json': { schema: okEnvelope(TwoFactorStepUpOpened) } },
    },
    400: errorResponse(
      'Wrong password (invalid_password), or the code is missing, not right or was just used (invalid_two_factor_code)',
    ),
    401: errorResponse('No valid session'),
    403: errorResponse(
      'This session was signed in without two-factor; sign in again with a code (reauth_required). Or, for adding a passkey, the sign-in is too old to finish one; sign in again (session_not_fresh)',
    ),
    409: errorResponse('Two-factor sign-in is off for this account (invalid_state)'),
    429: errorResponse('Too many tries, or too many wrong two-factor codes in a row'),
  },
});

const deleteRoute = createRoute({
  method: 'delete',
  path: '/api/v1/me',
  tags: ['account'],
  summary: "Delete the signed-in user's account",
  description:
    'Confirmed with the password and, with two-factor on while the server asks for it (ACCOUNT_DELETE_TWO_FACTOR), a code from the authenticator app or a backup code. A client that can ask for the code sends the header `x-knoqra-delete-code: 1`; it changes only the wording of the answer when the code is missing. A workspace the user is the only member of is closed: its data is deleted and the payment and ledger records the law requires are kept, anonymised. In a workspace with another owner the data stays and the user leaves. Every session ends.',
  security: [{ session: [] }],
  request: {
    body: { required: true, content: { 'application/json': { schema: DeleteAccount } } },
  },
  responses: {
    200: {
      description: 'The account is deleted',
      content: { 'application/json': { schema: okEnvelope(AccountDeleted) } },
    },
    400: errorResponse(
      'Wrong password (invalid_password), or two-factor is on and the code is missing or not right (invalid_two_factor_code)',
    ),
    401: errorResponse('No valid session'),
    409: errorResponse(
      'The user is the only owner of a workspace other people use, or a workspace changed during the deletion',
    ),
    429: errorResponse('Too many tries, or too many wrong two-factor codes in a row'),
    502: errorResponse('A subscription could not be cancelled; nothing was deleted'),
  },
});

export const me = new OpenAPIHono<AppEnv>()
  .openapi(route, async (c) => {
    const { tenant, session } = c.var;
    const [org] = await c.var.db
      .select({ id: organization.id, name: organization.name })
      .from(organization)
      .where(eq(organization.id, tenant.orgId))
      .limit(1);
    // The membership was just verified, and member.organization_id cascades on delete.
    if (!org) return fail(c, 409, 'no_active_org', 'Select an organization you belong to.');
    const { id, name, email, emailVerified } = session.user;
    const prefs = await loadPrefs(c.var.db, id);
    const confirm = emailConfirmationNeeded(c.env, emailVerified);
    return ok(
      c,
      {
        user: { id, name, email, emailConfirmationNeeded: confirm },
        organization: { ...org, role: tenant.role },
        prefs,
      },
      200,
    );
  })
  .openapi(patchRoute, async (c) => {
    const { db, tenant } = c.var;
    const { name } = c.req.valid('json');
    // The row is always the session user's own.
    const [updated] = await withTenant(db, tenant.orgId, async (tx) => {
      const rows = await tx
        .update(user)
        .set({ name, updatedAt: new Date() })
        .where(eq(user.id, tenant.userId))
        .returning({
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerified: user.emailVerified,
        });
      await insertUserAudit(tx, tenant, 'user.profile.update', ['name']);
      return rows;
    });
    if (!updated) return fail(c, 401, 'unauthenticated', 'Sign in to continue.');
    const [org] = await db
      .select({ id: organization.id, name: organization.name })
      .from(organization)
      .where(eq(organization.id, tenant.orgId))
      .limit(1);
    if (!org) return fail(c, 409, 'no_active_org', 'Select an organization you belong to.');
    const prefs = await loadPrefs(db, tenant.userId);
    const { emailVerified, ...profile } = updated;
    return ok(
      c,
      {
        user: {
          ...profile,
          emailConfirmationNeeded: emailConfirmationNeeded(c.env, emailVerified),
        },
        organization: { ...org, role: tenant.role },
        prefs,
      },
      200,
    );
  })
  .openapi(stepUpRoute, async (c) => {
    const { db, auth, session } = c.var;
    const userId = session.user.id;
    const sessionId = session.session.id;
    const { action, password, code } = c.req.valid('json');
    // With TWO_FACTOR_STEP_UP off, turning two-factor off, new backup codes and adding a passkey
    // need no code, so only the admin reset (which always needs one) steps up: nothing else spends
    // a code or adds to the lock while the switch is off.
    if (action !== 'admin-reset' && !twoFactorStepUpOn(c.env)) {
      return fail(
        c,
        409,
        'invalid_state',
        'This change needs no code now. Reload the page and try again.',
      );
    }
    // A session from before two-factor was turned on never steps up: the same rule as the change
    // itself (auth/auth.ts), checked first so no code is spent on it.
    if (needsTwoFactorSignIn(session)) {
      return fail(c, 403, 'reauth_required', NEEDS_TWO_FACTOR_SIGN_IN);
    }
    // Adding a passkey from a sign-in too old to finish it: say so before the password or the
    // code is checked, so no code is spent on an add Better Auth would refuse (auth/passkeys.ts).
    if (
      action === 'add-passkey' &&
      passkeyTooLate(
        session.session.createdAt,
        (await auth.$context).sessionConfig.freshAge,
        PASSKEY_CODE_MARGIN_SECONDS,
      )
    ) {
      return fail(
        c,
        403,
        'session_not_fresh',
        'For your safety, sign out and sign in again, then add the passkey.',
      );
    }
    // The password before the code, so a stolen session without it never spends a backup code or
    // adds to the lock. Too long a password is refused before it is hashed, as Better Auth does.
    const { maxPasswordLength } = (await auth.$context).password.config;
    if (
      password.length > maxPasswordLength ||
      !(await passwordMatches(auth, db, userId, password))
    ) {
      return fail(c, 400, 'invalid_password', 'That password is not right.');
    }
    const secondFactor = await checkSecondFactor(
      auth,
      db,
      userId,
      c.req.raw.headers,
      code,
      new Date(),
      { usedCode: (typed) => totpCodeUsed(db, userId, typed) },
    );
    if (secondFactor === 'locked') {
      c.header('Retry-After', String(TWO_FACTOR_LOCK_SECONDS));
      return fail(c, 429, 'rate_limited', TWO_FACTOR_LOCKED_MESSAGE);
    }
    if (secondFactor === 'not_required') {
      return fail(
        c,
        409,
        'invalid_state',
        'Two-factor sign-in is off for this account, so this change needs no code.',
      );
    }
    if (secondFactor === 'wrong') {
      return fail(c, 400, 'invalid_two_factor_code', CODE_NOT_RIGHT);
    }
    if (secondFactor === 'reused') {
      return fail(c, 400, 'invalid_two_factor_code', CODE_REUSED);
    }
    if (secondFactor === 'missing') {
      // Someone who signed in with their last backup code may make new ones without a code: there
      // is nothing left to type. Only right after that sign-in, only for new codes, and only when
      // the list reads back empty (a list that cannot be read counts as codes left).
      const lastCodeUsed =
        action === 'generate-backup-codes' &&
        (await signedInWithBackupCode(db, sessionId, userId)) &&
        (await noBackupCodesLeft(auth, userId));
      if (!lastCodeUsed) return fail(c, 400, 'invalid_two_factor_code', CODE_NEEDED);
    } else {
      // An accepted authenticator code is not taken again at a step-up while it is still valid.
      await rememberTotpCode(db, userId, typedCode(code));
    }
    const token = await openStepUp(db, { action, sessionId, userId });
    return ok(c, { token, expiresInSeconds: STEP_UP_SECONDS }, 200);
  })
  .openapi(deleteRoute, async (c) => {
    const { db, auth, session } = c.var;
    const userId = session.user.id;
    const { password, code } = c.req.valid('json');
    if (!(await passwordMatches(auth, db, userId, password))) {
      return fail(c, 400, 'invalid_password', 'That password is not right.');
    }
    const plan = await deletionPlan(db, userId);
    if (plan.blocked.length > 0) {
      return fail(
        c,
        409,
        'sole_owner_with_members',
        'You are the only owner of a workspace other people use. Make another member an owner before you delete your account.',
      );
    }
    // Only while ACCOUNT_DELETE_TWO_FACTOR is on; off, the password alone confirms and a `code` is
    // ignored. After the password and the plan, so a backup code is never used up on a deletion
    // that the password or the workspaces refuse anyway. Before anything is cancelled or deleted,
    // so a backup code can still be used up when a later step fails (the subscription cannot be
    // cancelled, a workspace changes meanwhile) and the account stays.
    if (deleteTwoFactorOn(c.env)) {
      const secondFactor = await checkSecondFactor(auth, db, userId, c.req.raw.headers, code);
      if (secondFactor === 'locked') {
        c.header('Retry-After', String(TWO_FACTOR_LOCK_SECONDS));
        return fail(c, 429, 'rate_limited', TWO_FACTOR_LOCKED_MESSAGE);
      }
      // `reused` only answers a caller that asks about used codes, which deletion does not.
      if (secondFactor === 'wrong' || secondFactor === 'reused') {
        return fail(c, 400, 'invalid_two_factor_code', CODE_NOT_RIGHT);
      }
      if (secondFactor === 'missing') {
        // A client that cannot ask for the code (an older app, a Desk tab opened before it could)
        // shows this message as it is, so it says where the account can be deleted instead.
        const asksForCode = c.req.header(DELETE_CODE_HEADER) === '1';
        return fail(
          c,
          400,
          'invalid_two_factor_code',
          asksForCode ? CODE_NEEDED : CODE_NEEDED_ELSEWHERE,
        );
      }
    }
    const extensions = c.env.EXTENSIONS ?? [];
    let keepProviderAccess: Map<string, boolean>;
    try {
      keepProviderAccess = await prepareWorkspaceClosures(c.env, db, extensions, plan.close);
    } catch (error) {
      logger.warn('account.delete_prepare_failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      return fail(
        c,
        502,
        'provider_unavailable',
        'Your subscription could not be cancelled, so nothing was deleted. Try again in a moment.',
      );
    }
    const newsletter = await newsletterLeaveFor(db, session.user);
    try {
      // Closing a workspace locks it, then deletes its rows: a webhook that locked one of those
      // rows first and then writes to the workspace forms a deadlock, and Postgres may abort the
      // deletion. The subscription is already cancelled by now, so run it once more. It is one
      // transaction that takes its locks and checks the plan again, and writes nothing outside it.
      await retryOnConflict(() => deleteAccount(db, extensions, userId, plan, keepProviderAccess));
    } catch (error) {
      if (!(error instanceof DeletionPlanChanged)) throw error;
      return fail(
        c,
        409,
        'invalid_state',
        'A workspace you belong to changed while your account was being deleted, so nothing was deleted. Try again.',
      );
    }
    // The user row took every session with it (cascade), which Better Auth's session hook never
    // sees: close the user's realtime sockets in each workspace they were in.
    await closeUserSockets(c.env, [...plan.close, ...plan.leave], userId, Date.now());
    runBackgroundTask(afterAccountDeleted(c.env, plan.close, newsletter), (p) => {
      c.executionCtx.waitUntil(p);
    });
    return ok(c, { deleted: true as const }, 200);
  });
