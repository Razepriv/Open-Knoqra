import { env } from 'cloudflare:workers';
import { createDb, member, organization, session, verification } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createAuth, signUpInviteToken } from '../src/auth/auth';
import type { Env } from '../src/env';
import { type ApiExtension, withExtensions } from '../src/extensions';
import { sentEmails } from '../src/lib/email';
import { PASSWORD, uniqueEmail, withAdminDb } from './helpers';

const ENV = env as unknown as Env;
const TOKEN = 'fixture-invite-token-0123456789abcdefghijklm';

async function teamOrg(): Promise<string> {
  const id = `org_inv_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await withAdminDb((db) =>
    db.insert(organization).values({
      id,
      name: 'Invited team',
      slug: `team-${id.toLowerCase()}`,
      createdAt: new Date(),
    }),
  );
  return id;
}

/** An extension that accepts TOKEN by adding the user to `orgId`, and refuses anything else. */
function joining(orgId: string): ApiExtension {
  return {
    name: 'test-invites',
    acceptSignUpInvite: async (db, signUp) => {
      if (signUp.inviteToken !== TOKEN) return null;
      await db.insert(member).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId: signUp.userId,
        role: 'member',
        createdAt: new Date(),
      });
      return orgId;
    },
  };
}

/** Signs up through Better Auth's server API with `extensions`, waiting for its background work. */
async function signUpWith(
  extensions: readonly ApiExtension[],
  email: string,
  inviteToken?: string,
): Promise<string> {
  const handle = createDb(ENV.DATABASE_URL as string);
  const pending: Promise<unknown>[] = [];
  try {
    const auth = createAuth(withExtensions(ENV, extensions), handle.db, {
      waitUntil: (promise) => {
        pending.push(promise);
      },
    });
    const body = {
      name: 'Invitee',
      email,
      password: PASSWORD,
      acceptTerms: true,
      ...(inviteToken ? { inviteToken } : {}),
    };
    const result = await auth.api.signUpEmail({
      body: body as { name: string; email: string; password: string },
    });
    await Promise.allSettled(pending);
    return result.user.id;
  } finally {
    await handle.close();
  }
}

const membershipsOf = (userId: string) =>
  withAdminDb(async (db) =>
    (
      await db
        .select({ orgId: member.organizationId })
        .from(member)
        .where(eq(member.userId, userId))
    ).map((r) => r.orgId),
  );
const sessionOrgsOf = (userId: string) =>
  withAdminDb(async (db) =>
    (
      await db
        .select({ orgId: session.activeOrganizationId })
        .from(session)
        .where(eq(session.userId, userId))
    ).map((r) => r.orgId),
  );
const heldWelcomeRows = (userId: string) =>
  withAdminDb((db) =>
    db
      .select({ id: verification.id })
      .from(verification)
      .where(eq(verification.identifier, `welcome-email:${userId}`)),
  );
const welcomesTo = (email: string) =>
  sentEmails.filter((m) => m.to === email && m.subject.startsWith('Welcome'));

describe('sign-up with an invitation', () => {
  it('reads the token only from a sign-up body with a token shape', () => {
    expect(signUpInviteToken({ path: '/sign-up/email', body: { inviteToken: TOKEN } })).toBe(TOKEN);
    expect(signUpInviteToken({ path: '/sign-in/email', body: { inviteToken: TOKEN } })).toBeNull();
    expect(
      signUpInviteToken({ path: '/sign-up/email', body: { inviteToken: 'no spaces allowed' } }),
    ).toBeNull();
    expect(signUpInviteToken(null)).toBeNull();
  });

  it('joins the invited workspace only: no personal workspace and no held welcome email', async () => {
    const orgId = await teamOrg();
    const email = uniqueEmail('invited');
    const userId = await signUpWith([joining(orgId)], email, TOKEN);
    expect(await membershipsOf(userId)).toEqual([orgId]);
    expect(await sessionOrgsOf(userId)).toEqual([orgId]);
    expect(await heldWelcomeRows(userId)).toHaveLength(0);
    expect(welcomesTo(email)).toHaveLength(0);
  });

  it('makes the personal workspace and holds the welcome as usual when no extension accepts the token', async () => {
    const orgId = await teamOrg();
    for (const extensions of [[], [joining(orgId)]] as const) {
      const email = uniqueEmail('not-invited');
      const userId = await signUpWith(extensions, email, 'another-token-0123456789abcdefgh');
      const orgs = await membershipsOf(userId);
      expect(orgs).toHaveLength(1);
      expect(orgs[0]).not.toBe(orgId);
      expect(await sessionOrgsOf(userId)).toEqual(orgs);
      expect(await heldWelcomeRows(userId)).toHaveLength(1);
    }
  });
});
