import {
  auditEvent,
  call,
  callEvent,
  contact,
  ledgerEntry,
  member,
  organization,
  phoneNumber,
  providerCredential,
  session,
  task,
  user,
  wallet,
} from '@knoqra/db';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  DeletionPlanChanged,
  type Disposition,
  deleteAccount,
  deletionPlan,
  lockAndConfirm,
} from '../src/account/delete-account';
import {
  api,
  get,
  PASSWORD,
  post,
  saveTelnyxCredential,
  seedSyncedNumber,
  signUp,
  signUpTeammate,
  uniqueEmail,
  withAdminDb,
  withAppDb,
} from './helpers';

interface Me {
  data: { user: { id: string }; organization: { id: string } };
}

async function whoAmI(cookie: string): Promise<{ userId: string; orgId: string }> {
  const r = await get('/api/v1/me', cookie);
  expect(r.status).toBe(200);
  const me = (await r.json()) as Me;
  return { userId: me.data.user.id, orgId: me.data.organization.id };
}

function deleteMe(cookie: string, password: string): Promise<Response> {
  return api('/api/v1/me', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ password }),
  });
}

async function addContact(cookie: string, name: string): Promise<void> {
  const phone = `+1202555${String(Math.floor(1000 + Math.random() * 8999))}`;
  const r = await post('/api/v1/contacts', cookie, { displayName: name, phone });
  expect(r.status).toBe(201);
}

const userExists = (userId: string) =>
  withAdminDb(async (db) => (await db.select().from(user).where(eq(user.id, userId))).length > 0);

const contactCount = (orgId: string) =>
  withAdminDb(
    async (db) => (await db.select().from(contact).where(eq(contact.organizationId, orgId))).length,
  );

describe('DELETE /api/v1/me', () => {
  it('refuses a wrong password and changes nothing', async () => {
    const cookie = await signUp(uniqueEmail('del-wrong'), 'Wrong Password');
    const { userId, orgId } = await whoAmI(cookie);
    await addContact(cookie, 'Kept Contact');

    const r = await deleteMe(cookie, 'not-the-password');
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('invalid_password');
    expect(await userExists(userId)).toBe(true);
    expect(await contactCount(orgId)).toBe(1);
    expect((await get('/api/v1/me', cookie)).status).toBe(200);
  });

  it('closes a personal workspace: data deleted, money records kept anonymised, signed out', async () => {
    const cookie = await signUp(uniqueEmail('del-solo'), 'Solo Owner');
    const { userId, orgId } = await whoAmI(cookie);
    await addContact(cookie, 'Gone Contact');
    // Opens the wallet (starter credit), then a manual adjustment with a free-text note.
    expect((await get('/api/v1/wallet', cookie)).status).toBe(200);
    await withAdminDb(async (db) => {
      const [w] = await db.select().from(wallet).where(eq(wallet.organizationId, orgId));
      if (!w) throw new Error('wallet missing');
      await db.insert(ledgerEntry).values({
        organizationId: orgId,
        walletId: w.id,
        kind: 'adjust',
        balanceDeltaMicros: 0,
        heldDeltaMicros: 0,
        idempotencyKey: `test-note-${crypto.randomUUID()}`,
        note: 'Refund for Solo Owner',
      });
    });

    const r = await deleteMe(cookie, PASSWORD);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ data: { deleted: true }, error: null });

    // Signed out everywhere: the session row went with the user.
    expect((await get('/api/v1/me', cookie)).status).toBe(401);
    expect(await userExists(userId)).toBe(false);
    expect(await contactCount(orgId)).toBe(0);

    await withAdminDb(async (db) => {
      const sessions = await db.select().from(session).where(eq(session.userId, userId));
      expect(sessions).toHaveLength(0);
      const members = await db.select().from(member).where(eq(member.organizationId, orgId));
      expect(members).toHaveLength(0);

      const [org] = await db.select().from(organization).where(eq(organization.id, orgId));
      expect(org?.name).toBe('Closed workspace');
      expect(org?.slug).toBe(`closed-${orgId.toLowerCase()}`);
      expect(JSON.parse(org?.metadata ?? '{}')).toHaveProperty('closedAt');

      const entries = await db
        .select()
        .from(ledgerEntry)
        .where(eq(ledgerEntry.organizationId, orgId));
      expect(entries.length).toBeGreaterThanOrEqual(2);
      expect(entries.every((e) => e.note === null)).toBe(true);
      const [w] = await db.select().from(wallet).where(eq(wallet.organizationId, orgId));
      expect(w).toBeDefined();

      const audits = await db
        .select()
        .from(auditEvent)
        .where(
          and(eq(auditEvent.organizationId, orgId), eq(auditEvent.action, 'user.account.delete')),
        );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.metadata).toEqual({ workspace: 'closed' });
    });
  });

  it('removes the provider credential of a closed workspace and keeps its numbers', async () => {
    const cookie = await signUp(uniqueEmail('del-cred'), 'Credential Owner');
    const { orgId } = await whoAmI(cookie);
    await saveTelnyxCredential(orgId, null);
    await seedSyncedNumber(orgId, `+1202555${String(Math.floor(1000 + Math.random() * 8999))}`);

    expect((await deleteMe(cookie, PASSWORD)).status).toBe(200);
    await withAdminDb(async (db) => {
      const credentials = await db
        .select()
        .from(providerCredential)
        .where(eq(providerCredential.organizationId, orgId));
      expect(credentials).toHaveLength(0);
      const numbers = await db
        .select()
        .from(phoneNumber)
        .where(eq(phoneNumber.organizationId, orgId));
      expect(numbers).toHaveLength(1);
    });
  });

  it('refuses when the user is the only owner of a workspace other people use', async () => {
    const cookie = await signUp(uniqueEmail('del-team-owner'), 'Team Owner');
    const { userId, orgId } = await whoAmI(cookie);
    await signUpTeammate(orgId);
    await addContact(cookie, 'Team Contact');

    const r = await deleteMe(cookie, PASSWORD);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
      'sole_owner_with_members',
    );
    expect(await userExists(userId)).toBe(true);
    expect(await contactCount(orgId)).toBe(1);
  });

  it('leaves a workspace that has an owner, keeping its data, and closes the personal one', async () => {
    const ownerCookie = await signUp(uniqueEmail('del-host'), 'Host Owner');
    const host = await whoAmI(ownerCookie);
    await addContact(ownerCookie, 'Host Contact');
    const mate = await signUpTeammate(host.orgId);
    // The teammate's own personal workspace, from sign-up.
    const personal = await withAdminDb(async (db) => {
      const rows = await db
        .select({ orgId: member.organizationId })
        .from(member)
        .where(eq(member.userId, mate.userId));
      return rows.map((r) => r.orgId).find((id) => id !== host.orgId);
    });
    expect(personal).toBeDefined();

    const r = await deleteMe(mate.cookie, PASSWORD);
    expect(r.status).toBe(200);
    expect(await userExists(mate.userId)).toBe(false);

    await withAdminDb(async (db) => {
      const [hostOrg] = await db.select().from(organization).where(eq(organization.id, host.orgId));
      expect(hostOrg?.name).not.toBe('Closed workspace');
      const hostMembers = await db
        .select()
        .from(member)
        .where(eq(member.organizationId, host.orgId));
      expect(hostMembers.map((m) => m.userId)).toEqual([host.userId]);
      const [closed] = await db
        .select()
        .from(organization)
        .where(eq(organization.id, personal as string));
      expect(closed?.name).toBe('Closed workspace');
      const left = await db
        .select()
        .from(auditEvent)
        .where(
          and(
            eq(auditEvent.organizationId, host.orgId),
            eq(auditEvent.action, 'user.account.delete'),
          ),
        );
      expect(left[0]?.metadata).toEqual({ workspace: 'left' });
    });
    expect(await contactCount(host.orgId)).toBe(1);
    expect((await get('/api/v1/me', ownerCookie)).status).toBe(200);
  });

  it('hands a leaving member’s tasks to the oldest remaining owner instead of deleting them', async () => {
    const ownerCookie = await signUp(uniqueEmail('del-task-host'), 'Task Host');
    const host = await whoAmI(ownerCookie);
    const mate = await signUpTeammate(host.orgId);
    const created = await post('/api/v1/tasks', mate.cookie, { title: 'Send the proposal' });
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as { data: { id: string } }).data.id;

    expect((await deleteMe(mate.cookie, PASSWORD)).status).toBe(200);

    const rows = await withAdminDb((db) => db.select().from(task).where(eq(task.id, taskId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ownerUserId).toBe(host.userId);
  });

  it('deletes nothing when a co-owner left after the plan was made (two owners deleting at once)', async () => {
    const ownerCookie = await signUp(uniqueEmail('del-coowner-a'), 'Co-owner A');
    const a = await whoAmI(ownerCookie);
    const b = await signUpTeammate(a.orgId);
    await withAdminDb((db) =>
      db
        .update(member)
        .set({ role: 'owner' })
        .where(and(eq(member.organizationId, a.orgId), eq(member.userId, b.userId))),
    );
    // A's plan sees B as the other owner, so A would leave the shared workspace.
    const stale = await withAdminDb((db) => deletionPlan(db, a.userId));
    expect(stale.leave).toContain(a.orgId);
    // B's own deletion lands first and takes B's membership with it.
    await withAdminDb((db) =>
      db.delete(member).where(and(eq(member.organizationId, a.orgId), eq(member.userId, b.userId))),
    );

    await expect(
      withAdminDb((db) => deleteAccount(db, [], a.userId, stale, new Map())),
    ).rejects.toBeInstanceOf(DeletionPlanChanged);
    expect(await userExists(a.userId)).toBe(true);
    const members = await withAdminDb((db) =>
      db.select().from(member).where(eq(member.organizationId, a.orgId)),
    );
    expect(members.map((m) => m.userId)).toEqual([a.userId]);
    // A fresh plan now sees A as the only member, and the deletion closes the workspace.
    expect((await withAdminDb((db) => deletionPlan(db, a.userId))).close).toContain(a.orgId);
  });

  it('keeps Better Auth delete-user switched off, so there is one deletion path', async () => {
    const cookie = await signUp(uniqueEmail('del-ba'), 'Better Auth');
    const r = await api('/api/auth/delete-user', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost:8787' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(r.status).toBe(404);
  });

  it('lets the app role close a workspace only inside its tenant transaction', async () => {
    const cookie = await signUp(uniqueEmail('del-guard'), 'Guarded');
    const { orgId } = await whoAmI(cookie);
    await expect(
      withAppDb((db) => db.execute(sql`select public.knoqra_close_workspace(${orgId}, false)`)),
    ).rejects.toThrow();
    expect(await contactCount(orgId)).toBe(0);
    await withAdminDb(async (db) => {
      const [org] = await db.select().from(organization).where(eq(organization.id, orgId));
      expect(org?.name).not.toBe('Closed workspace');
    });
  });
});

/** The Postgres error code under a failed query, or the error itself. */
function pgCode(error: unknown): string {
  const wrapped = error as { code?: string; cause?: { code?: string } };
  return wrapped.cause?.code ?? wrapped.code ?? String(error);
}

/**
 * Holds the lock an account deletion takes on `orgId` for `userId`, and meanwhile writes a task in
 * the workspace from another connection: 'written', or the Postgres code that stopped it.
 */
function writeWhileDeletionHolds(
  orgId: string,
  userId: string,
  expected: Disposition,
  ownerUserId: string,
): Promise<string> {
  return withAppDb((db) =>
    db.transaction(async (tx) => {
      await lockAndConfirm(tx, orgId, userId, expected);
      return withAdminDb((other) =>
        other.transaction(async (t) => {
          await t.execute(sql`set local lock_timeout = '300ms'`);
          await t.insert(task).values({
            organizationId: orgId,
            ownerUserId,
            title: 'Written during an account deletion',
          });
        }),
      ).then(
        () => 'written',
        (error: unknown) => pgCode(error),
      );
    }),
  );
}

describe('the lock an account deletion takes on each workspace', () => {
  it('keeps new rows out of a workspace it closes, which renames its slug, a key column', async () => {
    // Without it a row written during the close takes KEY SHARE on the workspace, and the close's
    // slug update then waits on it: with the row's own wait on a contact the close deleted, a
    // deadlock (40P01) that could fail DELETE /me after the subscription was cancelled.
    const solo = await whoAmI(await signUp(uniqueEmail('del-lock-close'), 'Solo'));
    expect((await withAppDb((db) => deletionPlan(db, solo.userId))).close).toEqual([solo.orgId]);
    expect(await writeWhileDeletionHolds(solo.orgId, solo.userId, 'close', solo.userId)).toBe(
      '55P03',
    );
  });

  it('lets rows into a workspace it only leaves', async () => {
    const host = await whoAmI(await signUp(uniqueEmail('del-lock-leave'), 'Host'));
    const mate = await signUpTeammate(host.orgId);
    expect((await withAppDb((db) => deletionPlan(db, mate.userId))).leave).toContain(host.orgId);
    expect(await writeWhileDeletionHolds(host.orgId, mate.userId, 'leave', host.userId)).toBe(
      'written',
    );
  });
});

/** Waits until a backend of this database is blocked on a lock while closing a workspace. */
async function closeBlockedOnALock(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const rows = await withAdminDb((db) =>
      db.execute<{ waiting: number }>(sql`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and query ilike '%knoqra_close_workspace%'`),
    );
    if ((rows.rows[0]?.waiting ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the deletion never waited on the call row');
}

describe('DELETE /api/v1/me while a call webhook writes to the workspace', () => {
  it('runs the deletion again when Postgres aborts it to break a deadlock', async () => {
    const cookie = await signUp(uniqueEmail('del-deadlock'), 'Solo');
    const solo = await whoAmI(cookie);
    const callId = crypto.randomUUID();
    await withAdminDb((db) =>
      db.insert(call).values({
        id: callId,
        organizationId: solo.orgId,
        userId: solo.userId,
        direction: 'outbound',
        state: 'connected',
        fromE164: '+12025550100',
        toE164: '+12025550199',
        provider: 'fake',
        clientState: crypto.randomUUID().replaceAll('-', ''),
      }),
    );
    let deletion: Promise<Response> | undefined;
    // A webhook for the call in the closing workspace: it locks the call row first (lockCall), and
    // takes nothing on the workspace until it writes the call's event.
    await withAdminDb((db) =>
      db.transaction(async (t) => {
        // This side never runs the deadlock check first, so Postgres aborts the deletion, which
        // waited first: the case that answered 500 after the subscription was already cancelled.
        await t.execute(sql`set local deadlock_timeout = '10s'`);
        await t.execute(sql`select id from call where id = ${callId} for update`);
        deletion = deleteMe(cookie, PASSWORD);
        // The deletion holds the workspace FOR UPDATE and waits on the call row...
        await closeBlockedOnALock();
        // ...and the event's foreign key needs the workspace: a deadlock.
        await t.insert(callEvent).values({
          organizationId: solo.orgId,
          callId,
          rawEventId: `raw_${crypto.randomUUID()}`,
          signal: 'hangup',
          stateBefore: 'connected',
          stateAfter: 'completed',
        });
      }),
    );
    const r = await (deletion as Promise<Response>);
    expect(r.status).toBe(200);
    expect(await userExists(solo.userId)).toBe(false);
  });
});
