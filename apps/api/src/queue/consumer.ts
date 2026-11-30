import { createDb, type Database } from '@knoqra/db';
import { connectionString, type Env } from '../env';
import { guardOutboundCall } from '../events/call-guard';
import { runCallMeter } from '../events/call-meter';
import { claimRawEvent, markIgnored, markParked, rawEventStatus } from '../events/raw-event';
import { dispatch, normalizerFor } from '../events/registry';
import { configureLogging, logger } from '../lib/logger';
import { MessageNotYetKnownError } from '../messaging/ingest';
import { reportError } from '../observability/report';
import { isCallMeterMessage, type QueueMessage } from './messages';

type Outcome = 'skipped' | 'ignored' | 'parked' | 'processed';

/** For tests: no network in tests. */
export interface ConsumerDeps {
  fetch?: typeof fetch;
}

/** A receipt can beat its own send's commit; give the send a moment before the next attempt. */
const NOT_YET_KNOWN_RETRY_SECONDS = 2;

/**
 * One delivery of one raw provider event:
 * 1. claim the row (attempts + 1) while it is pending or parked; a missing or final row is a no-op
 * 1b. the call guard: an outgoing call that dials an emergency number or that the API did not
 *    authorize is hung up and recorded here (events/call-guard.ts), and goes no further
 * 2. normalize the stored body; nothing to apply marks it ignored
 * 3. run the handler (calls or messages); parked records the reason, ignored marks the row final
 *    with nothing applied, processed commits with the handler's changes
 * 4. run the handler's best-effort side effects after commit
 */
async function processRawEvent(
  db: Database,
  env: Env,
  rawEventId: string,
  deps: ConsumerDeps,
): Promise<Outcome> {
  const raw = await claimRawEvent(db, rawEventId);
  if (!raw) {
    const status = await rawEventStatus(db, rawEventId);
    if (status === undefined) logger.debug('queue.skipped_missing', { rawEventId });
    else logger.debug('queue.skipped_final', { rawEventId, status });
    return 'skipped';
  }
  // Only open rows are claimed, and a row is given to a workspace only as it becomes final
  // (events/raw-event.ts), so here the column is still the connection that verified it.
  const connectorOrgId = raw.organizationId ?? null;
  const guard = await guardOutboundCall(
    { env, db, rawEventId, connectorOrgId, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
    raw.provider,
    raw.body,
  );
  if (guard.kind === 'blocked') return 'processed';
  if (guard.kind === 'refused') {
    await markIgnored(db, rawEventId);
    return 'ignored';
  }
  const event = normalizerFor(raw.provider, env)?.normalize(raw.body) ?? null;
  if (event === null) {
    await markIgnored(db, rawEventId);
    logger.debug('queue.ignored', { rawEventId, provider: raw.provider });
    return 'ignored';
  }
  const result = await dispatch({ env, db, rawEventId, connectorOrgId }, event);
  if (result.status === 'parked') {
    await markParked(db, rawEventId, result.reason);
    logger.info('queue.parked', { rawEventId, provider: raw.provider, reason: result.reason });
    return 'parked';
  }
  if (result.status === 'ignored') {
    await markIgnored(db, rawEventId);
    logger.warn('queue.ignored', { rawEventId, provider: raw.provider, reason: result.reason });
    return 'ignored';
  }
  try {
    await result.after();
  } catch (error) {
    // Already committed: a side-effect failure must not re-run the event.
    logger.error('queue.after_failed', { rawEventId, error });
    reportError(error, { where: 'queue' });
  }
  return 'processed';
}

/**
 * Applies queued provider events and runs mid-call meter steps (events/call-meter.ts). Parked,
 * ignored and replayed messages are acked. A receipt whose message is not yet known retries after a
 * short delay; any other unexpected error retries that message (the queue's max_retries then
 * dead-letters it). Logs carry ids, never the event body.
 */
export async function handleProviderEvents(
  batch: MessageBatch<QueueMessage>,
  env: Env,
  deps: ConsumerDeps = {},
): Promise<void> {
  configureLogging({ appEnv: env.APP_ENV });
  const { db, close } = createDb(connectionString(env));
  try {
    for (const msg of batch.messages) {
      const body: unknown = msg.body;
      if (isCallMeterMessage(body)) {
        try {
          await runCallMeter(db, env, body, deps);
          msg.ack();
        } catch (error) {
          logger.error('call_meter.failed', { callId: body.callId, step: body.step, error });
          reportError(error, { where: 'call_meter' });
          msg.retry();
        }
        continue;
      }
      const rawEventId = rawEventIdOf(body);
      if (rawEventId === null) {
        logger.error('queue.unknown_message', {});
        msg.ack();
        continue;
      }
      try {
        await processRawEvent(db, env, rawEventId, deps);
        msg.ack();
      } catch (error) {
        if (error instanceof MessageNotYetKnownError) {
          // Expected race, not a fault: not sent to Sentry.
          logger.warn('messaging.message_not_yet_known', { rawEventId });
          // The send that owns this receipt may not have stored its provider id yet.
          msg.retry({ delaySeconds: NOT_YET_KNOWN_RETRY_SECONDS });
        } else {
          logger.error('queue.process_failed', { rawEventId, error });
          reportError(error, { where: 'queue' });
          msg.retry();
        }
      }
    }
  } finally {
    await close().catch((error: unknown) => logger.warn('db.close_failed', { error }));
  }
}

/** The raw event id of a provider-event message, or null for anything else. */
export function rawEventIdOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const id = (body as { rawEventId?: unknown }).rawEventId;
  return typeof id === 'string' && id !== '' ? id : null;
}
