import { type QueueCandidate, type QueueResult, rankCallCandidates } from '@knoqra/core';
import { call, contact, contactPermissionEvent, type Tx, task } from '@knoqra/db';
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';

/** The most contacts looked at in one pass: the newest ones, plus any with an open task. */
const SCAN_LIMIT = 1500;
const TASK_SCAN_LIMIT = 500;
const DAY_MS = 24 * 60 * 60_000;

export interface QueueScope {
  orgId: string;
  /** Whose open tasks count: the person the queue is for. */
  userId: string;
}

/**
 * Loads the facts about a workspace's contacts (consent, open tasks, recent calls) and ranks them
 * (`rankCallCandidates` in @knoqra/core). Runs inside the workspace's tenant transaction.
 */
export async function loadCallQueue(
  tx: Tx,
  scope: QueueScope,
  options: { limit: number; includeClosed: boolean; fallbackZone: string | null; now?: Date },
): Promise<QueueResult> {
  const now = options.now ?? new Date();
  const active = and(isNull(contact.archivedAt), isNull(contact.mergedIntoId));

  // Contacts the person has an open task for, then the newest others.
  const taskRows = await tx
    .selectDistinctOn([task.contactId], {
      contactId: task.contactId,
      id: task.id,
      title: task.title,
      dueAt: task.dueAt,
    })
    .from(task)
    .where(
      and(eq(task.ownerUserId, scope.userId), eq(task.status, 'open'), isNotNull(task.contactId)),
    )
    .orderBy(task.contactId, task.dueKey, task.createdAt)
    .limit(TASK_SCAN_LIMIT);
  const dueByContact = new Map(
    taskRows.flatMap((t) =>
      t.contactId ? [[t.contactId, { id: t.id, title: t.title, dueAt: t.dueAt }] as const] : [],
    ),
  );

  const recent = await tx
    .select({ id: contact.id })
    .from(contact)
    .where(active)
    .orderBy(desc(contact.createdAt), desc(contact.id))
    .limit(SCAN_LIMIT);
  const ids = [...new Set([...dueByContact.keys(), ...recent.map((r) => r.id)])];
  if (ids.length === 0) return rankCallCandidates([], { now, ...options });

  const [contacts, consents, stats, lasts] = await Promise.all([
    tx
      .select({
        id: contact.id,
        displayName: contact.displayName,
        company: contact.company,
        phoneE164: contact.phoneE164,
        timezone: contact.timezone,
        tags: contact.tags,
        createdAt: contact.createdAt,
      })
      .from(contact)
      .where(and(inArray(contact.id, ids), active)),
    tx
      .selectDistinctOn([contactPermissionEvent.contactId], {
        contactId: contactPermissionEvent.contactId,
        status: contactPermissionEvent.status,
      })
      .from(contactPermissionEvent)
      .where(
        and(
          inArray(contactPermissionEvent.contactId, ids),
          eq(contactPermissionEvent.channel, 'manual_call'),
        ),
      )
      .orderBy(
        contactPermissionEvent.contactId,
        desc(contactPermissionEvent.createdAt),
        desc(contactPermissionEvent.id),
      ),
    tx
      .select({
        contactId: call.contactId,
        attempts:
          sql<number>`count(*) filter (where ${call.createdAt} > ${new Date(now.getTime() - 30 * DAY_MS)})`.mapWith(
            Number,
          ),
        wrong: sql<boolean>`coalesce(bool_or(${call.outcome} = 'wrong_number'), false)`,
      })
      .from(call)
      .where(and(inArray(call.contactId, ids), eq(call.direction, 'outbound')))
      .groupBy(call.contactId),
    tx
      .selectDistinctOn([call.contactId], {
        contactId: call.contactId,
        at: sql<Date>`coalesce(${call.endedAt}, ${call.createdAt})`.mapWith(call.createdAt),
        outcome: call.outcome,
      })
      .from(call)
      .where(
        and(
          inArray(call.contactId, ids),
          eq(call.direction, 'outbound'),
          // A call still going is not "the last call".
          isNotNull(call.endedAt),
          gt(call.createdAt, new Date(now.getTime() - 365 * DAY_MS)),
        ),
      )
      .orderBy(call.contactId, desc(call.createdAt), desc(call.id)),
  ]);

  const consentOf = new Map(consents.map((c) => [c.contactId, c.status]));
  const statsOf = new Map(stats.flatMap((s) => (s.contactId ? [[s.contactId, s] as const] : [])));
  const lastOf = new Map(lasts.flatMap((l) => (l.contactId ? [[l.contactId, l] as const] : [])));

  const candidates: QueueCandidate[] = contacts.map((c) => {
    const s = statsOf.get(c.id);
    const l = lastOf.get(c.id);
    return {
      contactId: c.id,
      displayName: c.displayName,
      company: c.company,
      phoneE164: c.phoneE164,
      timezone: c.timezone,
      tags: c.tags,
      createdAt: c.createdAt,
      consent: consentOf.get(c.id),
      dueTask: dueByContact.get(c.id) ?? null,
      attempts30d: s?.attempts ?? 0,
      lastCall: l ? { at: new Date(l.at), outcome: l.outcome } : null,
      everWrongNumber: s?.wrong ?? false,
    };
  });
  return rankCallCandidates(candidates, { now, ...options });
}
