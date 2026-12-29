import { type Database, type ProviderEventRaw, providerEventRaw, type Tx } from '@knoqra/db';
import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';

/** Statuses a queue delivery may still work on; anything else is final and a redelivery is a no-op. */
const OPEN_STATUSES = ['pending', 'parked'] as const;

/**
 * Counts this delivery as an attempt and returns the row, or undefined when the row is missing or
 * already final. One statement, so the status check and the increment cannot interleave.
 */
export async function claimRawEvent(
  db: Database,
  rawEventId: string,
): Promise<ProviderEventRaw | undefined> {
  const [row] = await db
    .update(providerEventRaw)
    .set({ attempts: sql`${providerEventRaw.attempts} + 1` })
    .where(
      and(eq(providerEventRaw.id, rawEventId), inArray(providerEventRaw.status, OPEN_STATUSES)),
    )
    .returning();
  return row;
}

/**
 * The workspace a row belongs to once an event is applied to `orgId`. A delivery from a shared
 * webhook URL is stored with no workspace; it holds message text and phone numbers, so once applied
 * it belongs to that workspace and goes when the workspace closes (knoqra_close_workspace). A row
 * from a connection's own URL keeps its workspace. Set only as a row becomes final: the consumer
 * reads `organization_id` of an open row as the connection that verified it.
 */
export const attributedTo = (orgId: string) =>
  sql`coalesce(${providerEventRaw.organizationId}, ${orgId})`;

/** Inside the tenant transaction that applied the event: commits with the call changes. */
export async function markProcessed(tx: Tx, rawEventId: string, orgId: string): Promise<void> {
  await tx
    .update(providerEventRaw)
    .set({
      status: 'processed',
      processedAt: new Date(),
      parkReason: null,
      organizationId: attributedTo(orgId),
    })
    .where(eq(providerEventRaw.id, rawEventId));
}

/** No tenant is known for these outcomes; the system table has no row-level security. */
export async function markIgnored(db: Database, rawEventId: string): Promise<void> {
  await db
    .update(providerEventRaw)
    .set({ status: 'ignored', processedAt: new Date() })
    .where(eq(providerEventRaw.id, rawEventId));
}

export async function markParked(db: Database, rawEventId: string, reason: string): Promise<void> {
  await db
    .update(providerEventRaw)
    .set({ status: 'parked', parkReason: reason })
    .where(eq(providerEventRaw.id, rawEventId));
}

/** Never overwrites a row that was processed or ignored after all. */
export async function markDeadLettered(db: Database, rawEventId: string): Promise<void> {
  await db
    .update(providerEventRaw)
    .set({ status: 'dead_lettered' })
    .where(
      and(eq(providerEventRaw.id, rawEventId), inArray(providerEventRaw.status, OPEN_STATUSES)),
    );
}

/** `park_reason` of a stored event whose queue send failed: the queue never got it. */
export const ENQUEUE_FAILED = 'enqueue_failed';

/** Notes that the queue did not take a stored event, so the next delivery or sweep sends it again. */
export async function markEnqueueFailed(db: Database, rawEventId: string): Promise<void> {
  await db
    .update(providerEventRaw)
    .set({ status: 'parked', parkReason: ENQUEUE_FAILED })
    .where(
      and(eq(providerEventRaw.id, rawEventId), inArray(providerEventRaw.status, OPEN_STATUSES)),
    );
}

/**
 * Takes the `enqueue_failed` mark off a row and says whether it was there: of several deliveries
 * at once, only the one that gets true sends the event again.
 */
export async function takeEnqueueFailed(db: Database, rawEventId: string): Promise<boolean> {
  const taken = await db
    .update(providerEventRaw)
    .set({ status: 'pending', parkReason: null })
    .where(
      and(
        eq(providerEventRaw.id, rawEventId),
        eq(providerEventRaw.status, 'parked'),
        eq(providerEventRaw.parkReason, ENQUEUE_FAILED),
      ),
    )
    .returning({ id: providerEventRaw.id });
  return taken.length > 0;
}

/** An event is worth applying late for this long; after that it stays where it is, to inspect. */
const RECOVERY_MAX_AGE_HOURS = 48;
/** Never worked on after this long: the queue does not have it. */
const NEVER_RUN_MINUTES = 2;
/** Worked on but neither final nor dead-lettered after this long: the queue lost it. */
const LOST_MINUTES = 60;
const RECOVERY_BATCH_SIZE = 200;

/**
 * Reopens the stored events the queue gave up on or never got, oldest first, and returns their ids
 * to send again. An event that keeps failing waits longer each time: (attempts so far)² minutes
 * after it arrived, so about half an hour, then hours. A `call.initiated` is never replayed: it
 * would ring for a caller long gone, and the call's other events record the call without it.
 */
export async function reopenLostEvents(db: Database, now: Date = new Date()): Promise<string[]> {
  const t = providerEventRaw;
  const at = sql`${now.toISOString()}::timestamptz`;
  const waited = (minutes: number) =>
    sql`${t.receivedAt} < ${at} - make_interval(mins => ${minutes}::int + ${t.attempts} * ${t.attempts})`;
  const lost = and(
    isNull(t.processedAt),
    gt(t.receivedAt, new Date(now.getTime() - RECOVERY_MAX_AGE_HOURS * 60 * 60 * 1000)),
    ne(t.eventType, 'call.initiated'),
    or(
      and(eq(t.status, 'pending'), eq(t.attempts, 0), waited(NEVER_RUN_MINUTES)),
      and(eq(t.status, 'pending'), gt(t.attempts, 0), waited(LOST_MINUTES)),
      and(eq(t.status, 'parked'), eq(t.parkReason, ENQUEUE_FAILED)),
      and(eq(t.status, 'dead_lettered'), waited(0)),
    ),
  );
  const reopened = await db
    .update(t)
    .set({ status: 'pending', parkReason: null })
    .where(
      and(
        inArray(
          t.id,
          db
            .select({ id: t.id })
            .from(t)
            .where(lost)
            .orderBy(t.receivedAt)
            .limit(RECOVERY_BATCH_SIZE),
        ),
        // Checked again on update: a row that became final meanwhile stays final.
        lost,
      ),
    )
    .returning({ id: t.id, receivedAt: t.receivedAt });
  return reopened
    .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
    .map((row) => row.id);
}

/** The row's status, or undefined when there is no such row (for skip diagnostics). */
export async function rawEventStatus(
  db: Database,
  rawEventId: string,
): Promise<ProviderEventRaw['status'] | undefined> {
  const [row] = await db
    .select({ status: providerEventRaw.status })
    .from(providerEventRaw)
    .where(eq(providerEventRaw.id, rawEventId))
    .limit(1);
  return row?.status;
}

/**
 * A raw event that reached no workspace is kept this long: well past any provider's redelivery
 * window, so a late retry of the same event still finds its row and is not applied twice.
 */
export const UNATTRIBUTED_RETENTION_DAYS = 7;
const PURGE_BATCH_SIZE = 1000;
/** Bounds one run; anything left over goes on the next day's run. */
const PURGE_MAX_BATCHES = 50;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Deletes the raw events that belong to no workspace (`organization_id` null: ignored, parked,
 * dead-lettered or never consumed) once they are older than the retention, whatever their status.
 * The app role may delete from this system table. A row that belongs to a workspace goes when the
 * workspace closes. Returns how many rows went.
 */
export async function purgeUnattributedRawEvents(
  db: Database,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - UNATTRIBUTED_RETENTION_DAYS * MS_PER_DAY);
  const unattributed = and(
    isNull(providerEventRaw.organizationId),
    lt(providerEventRaw.receivedAt, cutoff),
  );
  let purged = 0;
  for (let batch = 0; batch < PURGE_MAX_BATCHES; batch++) {
    const deleted = await db
      .delete(providerEventRaw)
      .where(
        and(
          inArray(
            providerEventRaw.id,
            db
              .select({ id: providerEventRaw.id })
              .from(providerEventRaw)
              .where(unattributed)
              .limit(PURGE_BATCH_SIZE),
          ),
          // Checked again on delete: a row applied to a workspace meanwhile stays.
          unattributed,
        ),
      )
      .returning({ id: providerEventRaw.id });
    purged += deleted.length;
    if (deleted.length < PURGE_BATCH_SIZE) break;
  }
  return purged;
}
