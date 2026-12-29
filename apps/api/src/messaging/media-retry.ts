import { type Database, type MessageAttachment, messageAttachment, withTenant } from '@knoqra/db';
import { and, asc, eq, gt, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { Env } from '../env';
import { downloadInbound, recordDownload } from './attachments';
import { loadMessageJson, publishMessage } from './send';
import { senderFor, telnyxMessagingClient } from './senders';

/*
 * Files contacts send are downloaded once as their message arrives (messaging/ingest.ts). One whose
 * download failed stays `pending`: it is tried again when its link is opened, and here in the
 * background, since the provider keeps a file only for a while.
 */

/** The first try comes this long after the file arrived; each later wait is twice as long. */
const FIRST_RETRY_MS = 5 * 60_000;
/** Then only opening the file tries again. */
const RETRY_MAX_AGE_MS = 24 * 60 * 60_000;
/** Files per workspace and run: a workspace with many must not hold up the others. */
const RETRY_BATCH_SIZE = 10;

/** Downloads a pending inbound file from the provider; the updated row, or undefined if still pending. */
export async function downloadAgain(
  env: Env,
  db: Database,
  row: MessageAttachment,
  fetchImpl: typeof fetch | undefined,
): Promise<MessageAttachment | undefined> {
  // The business number the file was sent to: the workspace's WhatsApp sender.
  const { client, businessNumber } = await withTenant(db, row.organizationId, async (tx) => {
    const sender = await senderFor(tx, env, 'whatsapp');
    return {
      client: await telnyxMessagingClient(tx, env, fetchImpl),
      businessNumber: sender?.address ?? '',
    };
  });
  const outcome = await downloadInbound(env, row, businessNumber, client);
  if (outcome.status === 'pending') return undefined;
  return withTenant(db, row.organizationId, async (tx) => {
    await recordDownload(tx, row, outcome);
    const [updated] = await tx
      .select()
      .from(messageAttachment)
      .where(eq(messageAttachment.id, row.id))
      .limit(1);
    return updated;
  });
}

/**
 * One workspace's step of the `inbound-media-retry` cron job. `updated_at` of a pending file is its
 * last try, so its age then is how long to wait for the next one: at 5, 10, 20, 40... minutes.
 */
export async function retryOrgMedia(
  db: Database,
  env: Env,
  orgId: string,
  opts: { now?: Date; fetch?: typeof fetch } = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const t = messageAttachment;
  const at = sql`${now.toISOString()}::timestamptz`;
  const due = await withTenant(db, orgId, async (tx) => {
    const rows = await tx
      .select()
      .from(t)
      .where(
        and(
          eq(t.status, 'pending'),
          eq(t.direction, 'inbound'),
          or(isNotNull(t.sourceUrl), isNotNull(t.providerMediaId)),
          gt(t.createdAt, new Date(now.getTime() - RETRY_MAX_AGE_MS)),
          lte(t.updatedAt, new Date(now.getTime() - FIRST_RETRY_MS)),
          sql`${at} - ${t.updatedAt} >= ${t.updatedAt} - ${t.createdAt}`,
        ),
      )
      .orderBy(asc(t.updatedAt))
      .limit(RETRY_BATCH_SIZE);
    for (const { id } of rows) await tx.update(t).set({ updatedAt: now }).where(eq(t.id, id));
    return rows;
  });
  for (const row of due) {
    const updated = await downloadAgain(env, db, row, opts.fetch);
    if (!updated?.messageId) continue;
    const { messageId } = updated;
    const json = await withTenant(db, orgId, (tx) => loadMessageJson(tx, env, messageId));
    if (json) await publishMessage(env, orgId, json);
  }
}
