import { type Database, type ProviderEventRaw, providerEventRaw, type Tx } from '@knoqra/db';
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';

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
