import { type Database, ledgerEntry, message, type Tx, withTenant } from '@knoqra/db';
import { and, asc, eq, inArray, isNull, lt, ne, notExists, notInArray, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Env } from '../env';
import { type IncludedUsage, includedUsageOf } from '../lib/included-usage';
import { logger } from '../lib/logger';
import { retryOnConflict } from '../lib/retry';
import { reportError } from '../observability/report';
import { closeMessageHolds } from './cost';
import { INTERRUPTED_AFTER_MS, INTERRUPTED_FAILURE } from './dispatch-sweep';
import type { MessageJson } from './json';
import { loadMessageJson, publishMessage } from './send';
import { type MessageRow, recordProviderResult } from './store';

/**
 * The message hold sweep. A message's hold (its wallet hold, or an edition's included text) closes
 * when a status that ends it applies: delivered, read, failed or a final `sent`. A message that
 * never gets one (a lost or unmapped receipt, or one that no longer routes to the workspace
 * because its sender changed) would keep its hold for good: out of the available balance and
 * counted against the stop cap of every later month. Once a hold is older than the window, this
 * closes it by one rule, decided under the message's row lock:
 *
 * - the provider took the message (it has a provider message id, or reached delivered or read):
 *   capture, as for a final `sent` (ruling AS: Telnyx bills what it took). A WhatsApp message
 *   waits longer, until WhatsApp has stopped trying to deliver it, so a failure it reports late
 *   still releases the hold instead of finding it captured;
 * - the message never left (no provider message id, failed, or no message at all): release;
 * - the message is still waiting for its first provider answer: it is failed and the hold
 *   released, so it is never sent this late. A send claimed within the dispatch sweep's window
 *   is left to that sweep.
 *
 * Every close is keyed by the message, the same keys the receipts use, so a run that repeats, or
 * a receipt that arrives after the sweep, posts nothing new.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** A message hold with no closing status this long after it was placed is closed by the sweep. */
export const STALE_MESSAGE_HOLD_MS = 7 * DAY_MS;
/**
 * WhatsApp keeps trying to deliver a message for up to 30 days, then reports it failed, and an
 * undelivered message is not billed. So a WhatsApp message the provider took is captured only once
 * this is over (a day more than the 30), never while a failure may still come.
 */
export const WHATSAPP_CAPTURE_AFTER_MS = 31 * DAY_MS;
/** The most holds of each kind one workspace has closed per run; the rest wait for the next. */
const BATCH = 200;

/** A message still waiting for its first send past the window is failed, never sent late. */
export const NOT_SENT_FAILURE = {
  code: 'provider_error',
  message: 'The message was not sent in time, so it will not be sent.',
  retryable: false,
} as const;

export type HoldSweepOutcome = 'captured' | 'released' | 'failed';

export interface HoldSweepResult {
  captured: number;
  released: number;
  failed: number;
  /** Messages whose close threw; they are tried again next run. */
  errors: number;
}

/** The provider took the message: it has the provider's id, or reached delivered or read. */
const providerTook = (row: Pick<MessageRow, 'status' | 'providerMessageId'>): boolean =>
  row.status !== 'failed' &&
  (row.providerMessageId !== null || row.status === 'delivered' || row.status === 'read');

/**
 * A WhatsApp message the provider took whose hold is too young to capture yet. The message row is
 * written in the same transaction as its hold, so the row's created_at is the hold's.
 */
const awaitsWhatsAppWindow = (row: MessageRow, now: Date): boolean =>
  row.channel === 'whatsapp' &&
  providerTook(row) &&
  row.createdAt.getTime() > now.getTime() - WHATSAPP_CAPTURE_AFTER_MS;

/**
 * Messages with a wallet hold placed before `before` that is still open, oldest first. A WhatsApp
 * message the provider took is left out until its hold is older than `captureWhatsAppBefore`, so
 * the batch never fills up with holds that are not due yet.
 */
async function staleWalletHolds(
  tx: Tx,
  orgId: string,
  before: Date,
  captureWhatsAppBefore: Date,
): Promise<string[]> {
  const close = alias(ledgerEntry, 'close');
  const rows = await tx
    .select({ messageId: ledgerEntry.refId })
    .from(ledgerEntry)
    .leftJoin(
      message,
      and(
        eq(message.organizationId, ledgerEntry.organizationId),
        eq(message.id, ledgerEntry.refId),
      ),
    )
    .where(
      and(
        eq(ledgerEntry.organizationId, orgId),
        eq(ledgerEntry.kind, 'reserve'),
        eq(ledgerEntry.refType, 'message'),
        lt(ledgerEntry.createdAt, before),
        // Due now, or not a WhatsApp message the provider took (the inverse of providerTook).
        or(
          lt(ledgerEntry.createdAt, captureWhatsAppBefore),
          isNull(message.id),
          ne(message.channel, 'whatsapp'),
          eq(message.status, 'failed'),
          and(isNull(message.providerMessageId), notInArray(message.status, ['delivered', 'read'])),
        ),
        notExists(
          tx
            .select({ id: close.id })
            .from(close)
            .where(
              and(
                eq(close.organizationId, ledgerEntry.organizationId),
                eq(close.reservationId, ledgerEntry.id),
                inArray(close.kind, ['capture', 'release']),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(ledgerEntry.createdAt), asc(ledgerEntry.id))
    .limit(BATCH);
  return rows.flatMap((row) => (row.messageId === null ? [] : [row.messageId]));
}

/** Closes one message's holds by the rule above, under its row lock. Null: left for now. */
async function closeStale(
  tx: Tx,
  env: Env,
  included: IncludedUsage,
  orgId: string,
  messageId: string,
  now: Date,
): Promise<{ outcome: HoldSweepOutcome; json?: MessageJson } | null> {
  const [row] = await tx
    .select()
    .from(message)
    .where(eq(message.id, messageId))
    .limit(1)
    .for('update');
  if (!row) {
    await closeMessageHolds(tx, { orgId, messageId, capture: null }, included);
    return { outcome: 'released' };
  }
  const awaitingSend = row.status === 'queued' && row.dispatchPayload !== null;
  if (awaitingSend) {
    const claimed = row.dispatchClaimedAt;
    // A worker may be talking to the provider right now: the dispatch sweep settles that one.
    if (claimed && claimed.getTime() > now.getTime() - INTERRUPTED_AFTER_MS) return null;
    // The status rules release the hold, and clearing the payload means it is never sent.
    await recordProviderResult(
      tx,
      messageId,
      { ok: false, failure: { ...(claimed ? INTERRUPTED_FAILURE : NOT_SENT_FAILURE) } },
      included,
    );
    const json = await loadMessageJson(tx, env, messageId);
    return json ? { outcome: 'failed', json } : { outcome: 'failed' };
  }
  // It may have been taken since the scan: a WhatsApp one then waits for its window.
  if (awaitsWhatsAppWindow(row, now)) return null;
  const taken = providerTook(row);
  await closeMessageHolds(tx, { orgId, messageId, capture: taken ? row.channel : null }, included);
  return { outcome: taken ? 'captured' : 'released' };
}

/**
 * One workspace's sweep: closes each message hold (wallet or included) older than the window
 * that is still open, one transaction per message so a failure skips only that message.
 * `now` exists for tests; production omits it.
 */
export async function sweepOrgMessageHolds(
  db: Database,
  env: Env,
  orgId: string,
  now = new Date(),
): Promise<HoldSweepResult> {
  const before = new Date(now.getTime() - STALE_MESSAGE_HOLD_MS);
  const captureWhatsAppBefore = new Date(now.getTime() - WHATSAPP_CAPTURE_AFTER_MS);
  const included = includedUsageOf(env);
  const messageIds = await withTenant(db, orgId, async (tx) => {
    // Included holds are SMS only, so the WhatsApp window never applies to them.
    const wallet = await staleWalletHolds(tx, orgId, before, captureWhatsAppBefore);
    const covered = await included.staleMessageHolds(tx, { orgId, before, limit: BATCH });
    return [...new Set([...wallet, ...covered])];
  });
  const result: HoldSweepResult = { captured: 0, released: 0, failed: 0, errors: 0 };
  for (const messageId of messageIds) {
    try {
      const closed = await retryOnConflict(() =>
        withTenant(db, orgId, (tx) => closeStale(tx, env, included, orgId, messageId, now)),
      );
      if (closed === null) continue;
      result[closed.outcome] += 1;
      if (closed.json) await publishMessage(env, orgId, closed.json);
    } catch (error) {
      result.errors += 1;
      logger.error('messaging.hold_sweep_failed', { orgId, messageId, error });
      // The sweep moves on, so the cron runner never sees this error.
      reportError(error, { where: 'cron' });
    }
  }
  if (messageIds.length > 0) logger.info('messaging.holds_swept', { orgId, ...result });
  return result;
}
