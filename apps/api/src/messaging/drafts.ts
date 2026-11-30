import { type Database, messageAttachment, type Tx, withTenant } from '@knoqra/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Env } from '../env';
import { logger } from '../lib/logger';
import { storageKey } from './attachments';

/*
 * Unsent uploads ("drafts"): outbound files not yet attached to a message. Each one sits in object
 * storage until it is sent, so a workspace may hold only so many at once, and the media-draft-sweep
 * cron job (cron/jobs.ts) removes the ones nobody sent.
 */

/** Unsent files one workspace may hold at once. Uploads still in flight count. */
export const MAX_DRAFT_FILES = 50;
/** Their total declared size: five of the largest documents WhatsApp takes. */
export const MAX_DRAFT_BYTES = 500 * 1024 * 1024;
/** An unsent file is removed this long after its upload. rls.sql (knoqra_delete_stale_drafts) fixes the same age. */
export const DRAFT_TTL_HOURS = 24;

/** Rows per sweep transaction. R2 deletes up to 1,000 keys per call; the database function caps it there too. */
const SWEEP_BATCH = 100;
/** Batches per workspace per run, so one large backlog cannot hold up the walk. The rest goes next run. */
const SWEEP_MAX_BATCHES = 10;

/**
 * Whether the workspace may take one more unsent file of `sizeBytes`. Counts outbound files with no
 * message that are in flight (`pending`) or `stored`; a failed upload holds no file. Call it in the
 * transaction that inserts the upload's row: the advisory lock makes concurrent uploads take turns,
 * so they cannot pass the cap together.
 */
export async function hasDraftRoom(tx: Tx, orgId: string, sizeBytes: number): Promise<boolean> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`media-drafts:${orgId}`}, 0))`,
  );
  const [usage] = await tx
    .select({
      files: sql<number>`count(*)::int`,
      bytes: sql<number>`coalesce(sum(${messageAttachment.sizeBytes}), 0)::float8`.mapWith(Number),
    })
    .from(messageAttachment)
    .where(
      and(
        eq(messageAttachment.organizationId, orgId),
        eq(messageAttachment.direction, 'outbound'),
        isNull(messageAttachment.messageId),
        inArray(messageAttachment.status, ['pending', 'stored']),
      ),
    );
  const files = usage?.files ?? 0;
  const bytes = usage?.bytes ?? 0;
  return files < MAX_DRAFT_FILES && bytes + sizeBytes <= MAX_DRAFT_BYTES;
}

/**
 * One workspace's sweep: removes unsent files older than DRAFT_TTL_HOURS from object storage and
 * the database, in batches. Each batch is one tenant transaction: the database function deletes the
 * rows (outbound drafts only, old ones only, skipping any a send holds locked), then the stored
 * files are deleted, and only then does the transaction commit. A storage failure rolls the rows
 * back for the next run, so no row is lost while its file stays. A send that comes for a draft in
 * the meantime waits for the commit and then finds no file. Without a bucket nothing is removed.
 * Returns how many files it removed.
 */
export async function sweepOrgDrafts(
  db: Database,
  env: Env,
  orgId: string,
  opts: { batchSize?: number } = {},
): Promise<number> {
  const bucket = env.MEDIA;
  if (!bucket) return 0;
  const batchSize = Math.min(Math.max(1, opts.batchSize ?? SWEEP_BATCH), 1000);
  let removed = 0;
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
    const count = await withTenant(db, orgId, async (tx) => {
      const result = await tx.execute<{ attachment_id: string }>(
        sql`select attachment_id from knoqra_delete_stale_drafts(${orgId}, ${batchSize}::int)`,
      );
      const ids = result.rows.map((row) => row.attachment_id);
      // Every upload is stored under this key, whether or not its row got as far as recording it.
      if (ids.length > 0) await bucket.delete(ids.map((id) => storageKey(orgId, id)));
      return ids.length;
    });
    removed += count;
    if (count < batchSize) break;
  }
  if (removed > 0) logger.info('messaging.drafts_swept', { orgId, removed });
  return removed;
}
