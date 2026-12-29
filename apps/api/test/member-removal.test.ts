import { member, task, withTenant } from '@knoqra/db';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { lockOrganization, reassignMemberWork, removeMember } from '../src/account/member-removal';
import type { ApiExtension } from '../src/extensions';
import { logger } from '../src/lib/logger';
import { get, post, signUp, signUpTeammate, uniqueEmail, withAdminDb, withAppDb } from './helpers';

type MeBody = { data: { organization: { id: string }; user: { id: string } } };

async function owner(label: string) {
  const cookie = await signUp(uniqueEmail(label), 'Owner');
  const me = ((await (await get('/api/v1/me', cookie)).json()) as MeBody).data;
  return { cookie, userId: me.user.id, orgId: me.organization.id };
}

function recorder(calls: unknown[]): ApiExtension {
  return {
    name: 'recorder',
    memberRemoved: async (_tx, orgId, userId, opts) => {
      calls.push({ orgId, userId, ...opts });
    },
  };
}

const setRole = (orgId: string, userId: string, role: string) =>
  withAdminDb((db) =>
    db
      .update(member)
      .set({ role })
      .where(and(eq(member.organizationId, orgId), eq(member.userId, userId))),
  );

describe('removeMember', () => {
  it('re-owns tasks, tells extensions, ends the membership and repoints sessions', async () => {
    const host = await owner('rm-host');
    const mate = await signUpTeammate(host.orgId);
    const created = await post('/api/v1/tasks', mate.cookie, { title: 'Call the supplier' });
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as { data: { id: string } }).data.id;
    const calls: unknown[] = [];

    const outcome = await withAppDb((db) =>
      removeMember(db, [recorder(calls)], {
        orgId: host.orgId,
        userId: mate.userId,
        reassignTo: host.userId,
        actorUserId: host.userId,
      }),
    );

    expect(outcome).toMatchObject({ kind: 'removed', tasksMoved: 1 });
    expect(calls).toEqual([
      { orgId: host.orgId, userId: mate.userId, reassignTo: host.userId, actorUserId: host.userId },
    ]);
    const [moved] = await withAppDb((db) =>
      withTenant(db, host.orgId, (tx) => tx.select().from(task).where(eq(task.id, taskId))),
    );
    expect(moved?.ownerUserId).toBe(host.userId);
    const rows = await withAdminDb((db) =>
      db
        .select()
        .from(member)
        .where(and(eq(member.organizationId, host.orgId), eq(member.userId, mate.userId))),
    );
    expect(rows).toHaveLength(0);
    // The teammate has a personal workspace from sign-up: their session moved there.
    const me = ((await (await get('/api/v1/me', mate.cookie)).json()) as MeBody).data;
    expect(me.organization.id).not.toBe(host.orgId);
    if (outcome.kind === 'removed') expect(outcome.nextOrgId).toBe(me.organization.id);
  });

  it('refuses self-removal, admins removing managers, members removing anyone and bad targets', async () => {
    const host = await owner('rm-refuse');
    const admin = await signUpTeammate(host.orgId);
    const plain = await signUpTeammate(host.orgId);
    await setRole(host.orgId, admin.userId, 'admin');
    const stranger = await owner('rm-stranger');
    const run = (input: Parameters<typeof removeMember>[2]) =>
      withAppDb((db) => removeMember(db, [], input));

    expect(
      await run({
        orgId: host.orgId,
        userId: host.userId,
        reassignTo: admin.userId,
        actorUserId: host.userId,
      }),
    ).toEqual({ kind: 'forbidden' });
    expect(
      await run({
        orgId: host.orgId,
        userId: host.userId,
        reassignTo: admin.userId,
        actorUserId: admin.userId,
      }),
    ).toEqual({ kind: 'forbidden' });
    expect(
      await run({
        orgId: host.orgId,
        userId: admin.userId,
        reassignTo: host.userId,
        actorUserId: plain.userId,
      }),
    ).toEqual({ kind: 'forbidden' });
    expect(
      await run({
        orgId: host.orgId,
        userId: plain.userId,
        reassignTo: plain.userId,
        actorUserId: host.userId,
      }),
    ).toEqual({ kind: 'invalid_reassign' });
    expect(
      await run({
        orgId: host.orgId,
        userId: plain.userId,
        reassignTo: stranger.userId,
        actorUserId: host.userId,
      }),
    ).toEqual({ kind: 'invalid_reassign' });
    expect(
      await run({
        orgId: host.orgId,
        userId: stranger.userId,
        reassignTo: host.userId,
        actorUserId: host.userId,
      }),
    ).toEqual({ kind: 'not_member' });
    expect(
      await run({
        orgId: host.orgId,
        userId: plain.userId,
        reassignTo: admin.userId,
        actorUserId: admin.userId,
      }),
    ).toMatchObject({ kind: 'removed' });
  });

  it('lets only one of two owners who remove each other at once succeed, so an owner always remains', async () => {
    const host = await owner('rm-race');
    const second = await signUpTeammate(host.orgId);
    const plain = await signUpTeammate(host.orgId);
    await setRole(host.orgId, second.userId, 'owner');
    const [a, b] = await Promise.all([
      withAppDb((db) =>
        removeMember(db, [], {
          orgId: host.orgId,
          userId: second.userId,
          reassignTo: plain.userId,
          actorUserId: host.userId,
        }),
      ),
      withAppDb((db) =>
        removeMember(db, [], {
          orgId: host.orgId,
          userId: host.userId,
          reassignTo: plain.userId,
          actorUserId: second.userId,
        }),
      ),
    ]);
    expect([a.kind, b.kind].sort()).toEqual(['forbidden', 'removed']);
    const owners = await withAdminDb((db) =>
      db
        .select()
        .from(member)
        .where(and(eq(member.organizationId, host.orgId), eq(member.role, 'owner'))),
    );
    expect(owners).toHaveLength(1);
  });
});

/** Postgres's error code behind a failed query (drizzle wraps it as the cause). */
function pgCode(error: unknown): string {
  const wrapped = error as { code?: string; cause?: { code?: string } };
  return wrapped.cause?.code ?? wrapped.code ?? String(error);
}

describe('reassignMemberWork', () => {
  it('records the leaving member as the actor when none is named, and says so in the log', async () => {
    const host = await owner('rm-no-actor');
    const mate = await signUpTeammate(host.orgId);
    const calls: unknown[] = [];
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      await withAppDb((db) =>
        withTenant(db, host.orgId, (tx) =>
          reassignMemberWork(tx, [recorder(calls)], {
            orgId: host.orgId,
            userId: mate.userId,
            reassignTo: host.userId,
          }),
        ),
      );
      expect(calls).toEqual([
        {
          orgId: host.orgId,
          userId: mate.userId,
          reassignTo: host.userId,
          actorUserId: mate.userId,
        },
      ]);
      expect(warn).toHaveBeenCalledWith('member.remove_actor_missing', {
        organizationId: host.orgId,
      });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('lockOrganization', () => {
  it('lets the workspace keep writing rows while a team change holds it, and still orders team changes', async () => {
    const host = await owner('lock-fk');
    const outcome = await withAppDb((db) =>
      withTenant(db, host.orgId, async (tx) => {
        // A team change, such as an account deletion leaving this workspace, holds the lock...
        await lockOrganization(tx, host.orgId);
        // ...while a webhook writes a row in the workspace: its foreign key check reads the
        // organization row, and must not wait for the team change to end.
        const write = await withAdminDb((other) =>
          other.transaction(async (t) => {
            await t.execute(sql`set local lock_timeout = '2s'`);
            await t
              .insert(task)
              .values({
                organizationId: host.orgId,
                ownerUserId: host.userId,
                title: 'Written during a team change',
              })
              .returning({ id: task.id });
          }),
        ).then(
          () => 'written',
          (error: unknown) => pgCode(error),
        );
        // A second team change still waits for the first (55P03: lock_timeout ran out).
        const second = await withAppDb((other) =>
          withTenant(other, host.orgId, async (t) => {
            await t.execute(sql`set local lock_timeout = '300ms'`);
            await lockOrganization(t, host.orgId);
          }),
        ).then(
          () => 'locked',
          (error: unknown) => pgCode(error),
        );
        return { write, second };
      }),
    );
    expect(outcome).toEqual({ write: 'written', second: '55P03' });
  });
});
