import {
  auditEvent,
  type Database,
  member,
  organization,
  session,
  type Tx,
  task,
  withTenant,
} from '@knoqra/db';
import { and, asc, eq, ne } from 'drizzle-orm';
import { revokeAgentAccess } from '../auth/agent-access';
import type { ApiExtension } from '../extensions';
import { logger } from '../lib/logger';
import { canManage, isOwner } from '../lib/roles';

/**
 * Taking a member out of a workspace: by an owner or admin (an edition's team route), or because
 * the member deletes their account (delete-account.ts). Generic: with no extension it re-owns the
 * member's tasks, removes the membership and repoints their sessions.
 */
export interface MemberWork {
  orgId: string;
  userId: string;
  /** Another member of `orgId`, who takes the leaving member's work. */
  reassignTo: string;
  /**
   * Who removed them; the leaving member themselves when they delete their account. Pass it
   * always: without it the leaving member is recorded as the actor, and the log says so.
   */
  actorUserId?: string;
}

/**
 * Hands the member's work in `orgId` to `reassignTo`, inside the caller's tenant transaction and
 * before the membership or the user row goes: every task they own, open or done (tasks cascade
 * with the user row otherwise), then each extension's own records.
 */
export async function reassignMemberWork(
  tx: Tx,
  extensions: readonly ApiExtension[],
  work: MemberWork,
): Promise<{ tasksMoved: number }> {
  const moved = await tx
    .update(task)
    .set({ ownerUserId: work.reassignTo })
    .where(and(eq(task.organizationId, work.orgId), eq(task.ownerUserId, work.userId)))
    .returning({ id: task.id });
  if (work.actorUserId === undefined) {
    logger.warn('member.remove_actor_missing', { organizationId: work.orgId });
  }
  const actorUserId = work.actorUserId ?? work.userId;
  for (const extension of extensions) {
    await extension.memberRemoved?.(tx, work.orgId, work.userId, {
      reassignTo: work.reassignTo,
      actorUserId,
    });
  }
  return { tasksMoved: moved.length };
}

/**
 * Locks the organization row for the rest of the transaction. Every change to who is in a
 * workspace takes it first (removals, account-deletion leaves and closes, invitations, joins, role
 * changes, seats), so they run one after the other and never race. Both strengths conflict with
 * each other, so the order holds whichever a holder takes.
 *
 * FOR NO KEY UPDATE by default: most holders only need the row kept from changing and each other
 * kept out. They never change a key column, so they leave alone the KEY SHARE lock that every
 * foreign-key check takes, and the workspace's calls, messages and ledger entries keep landing
 * while, say, a member is removed.
 *
 * FOR UPDATE (`strength: 'update'`) for closing a workspace: `knoqra_close_workspace` renames its
 * slug, a unique column, which is a key update. Under NO KEY UPDATE a row written during the close
 * would take KEY SHARE, and the slug update would wait on it, while the row's own foreign key could
 * wait on a contact the close deleted: a deadlock. FOR UPDATE keeps such rows out from the start.
 */
export async function lockOrganization(
  tx: Tx,
  orgId: string,
  strength: 'update' | 'no key update' = 'no key update',
): Promise<void> {
  const rows = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, orgId))
    .for(strength);
  if (rows.length !== 1) throw new Error('lockOrganization: no such workspace');
}

/** Who takes a leaving member's work by default: the oldest other owner, else the oldest other member. */
export async function oldestOtherOwner(
  tx: Tx,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const others = await tx
    .select({ userId: member.userId, role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, orgId), ne(member.userId, userId)))
    .orderBy(asc(member.createdAt), asc(member.id));
  return (others.find((o) => isOwner(o.role)) ?? others[0])?.userId ?? null;
}

export interface RemoveMemberInput extends MemberWork {
  actorUserId: string;
}

export type RemoveMemberOutcome =
  | { kind: 'removed'; tasksMoved: number; nextOrgId: string | null }
  | { kind: 'not_member' }
  | { kind: 'forbidden' }
  | { kind: 'invalid_reassign' }
  | { kind: 'last_owner' };

/**
 * Removes `userId` from `orgId` in one tenant transaction. The organization row is locked first,
 * then both roles are read under that lock (never the role the request started with), so two
 * owners removing each other at once cannot both succeed. Owners remove anyone but themselves;
 * admins remove plain members only; nobody removes themselves here (account deletion is the way
 * out); the last owner is never removed. The member's work goes to `reassignTo`, their sessions
 * in the workspace move to their oldest other membership (or none, so the next request answers
 * 409), the AI agents they approved for the workspace lose access, and the removal is audited. The
 * caller closes the member's realtime sockets after commit (`disconnectUser` in lib/realtime.ts).
 */
export async function removeMember(
  db: Database,
  extensions: readonly ApiExtension[],
  input: RemoveMemberInput,
): Promise<RemoveMemberOutcome> {
  return withTenant(db, input.orgId, async (tx) => {
    await lockOrganization(tx, input.orgId);
    const rows = await tx
      .select({ userId: member.userId, role: member.role })
      .from(member)
      .where(eq(member.organizationId, input.orgId));
    const leaving = rows.find((r) => r.userId === input.userId);
    if (!leaving) return { kind: 'not_member' };
    // The actor's role as it is now, under the lock: a request that started as an owner who was
    // removed or demoted a moment ago is refused.
    const actor = rows.find((r) => r.userId === input.actorUserId);
    if (
      !actor ||
      input.userId === input.actorUserId ||
      !canManage(actor.role) ||
      (canManage(leaving.role) && !isOwner(actor.role))
    ) {
      return { kind: 'forbidden' };
    }
    if (isOwner(leaving.role) && !rows.some((r) => r.userId !== input.userId && isOwner(r.role))) {
      return { kind: 'last_owner' };
    }
    if (input.reassignTo === input.userId || !rows.some((r) => r.userId === input.reassignTo)) {
      return { kind: 'invalid_reassign' };
    }
    const { tasksMoved } = await reassignMemberWork(tx, extensions, input);
    await tx
      .delete(member)
      .where(and(eq(member.organizationId, input.orgId), eq(member.userId, input.userId)));
    const [next] = await tx
      .select({ orgId: member.organizationId })
      .from(member)
      .where(eq(member.userId, input.userId))
      .orderBy(asc(member.createdAt), asc(member.id))
      .limit(1);
    const nextOrgId = next?.orgId ?? null;
    await tx
      .update(session)
      .set({ activeOrganizationId: nextOrgId })
      .where(and(eq(session.userId, input.userId), eq(session.activeOrganizationId, input.orgId)));
    // Their AI agents stop with the membership check already; without this, an invitation back
    // would also bring back agents nobody approved again.
    await revokeAgentAccess(tx, input.userId, input.orgId);
    await tx.insert(auditEvent).values({
      organizationId: input.orgId,
      actorUserId: input.actorUserId,
      entityType: 'member',
      action: 'member.remove',
      outcome: 'allowed',
      entityId: input.userId,
      metadata: { reassignTo: input.reassignTo, tasksMoved },
    });
    return { kind: 'removed', tasksMoved, nextOrgId };
  });
}
