import { createDb, type Database, providerEventRaw } from '@knoqra/db';
import { type NormalizedCallEvent, telnyxCallLeg } from '@knoqra/providers';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { connectionString, type Env } from '../env';
import { guardOutboundCall } from '../events/call-guard';
import { runCallMeter } from '../events/call-meter';
import { isExtensionEvent, replayToExtensions } from '../events/extension-event';
import { claimRawEvent, markIgnored, markParked, rawEventStatus } from '../events/raw-event';
import { dispatch, type HandlerResult, normalizerFor } from '../events/registry';
import { handleRingLegEvent, RingCallNotYetKnownError } from '../events/ring-leg';
import { configureLogging, logger } from '../lib/logger';
import { isDrivenLeg, ringLegOf } from '../lib/ring-leg';
import { MessageNotYetKnownError } from '../messaging/ingest';
import { reportError } from '../observability/report';
import { isCallMeterMessage, type QueueMessage } from './messages';

export type Outcome = 'skipped' | 'ignored' | 'parked' | 'processed';

/** For tests: no network in tests. */
export interface ConsumerDeps {
  fetch?: typeof fetch;
}

/** Where a processed event's best-effort side effects run, once its changes are committed. */
export type RunAfter = (after: () => Promise<void>) => void;

/** A receipt can beat its own send's commit; give the send a moment before the next attempt. */
const NOT_YET_KNOWN_RETRY_SECONDS = 2;

/**
 * A call event that came before its call is known (Telnyx's `call.hangup` or `call.answered` of
 * an inbound call can reach us before its `call.initiated` is applied, and names no direction, so
 * it cannot create the call itself) is tried again this many times in all, counting every
 * delivery (the webhook fast path's, the queue's) before it is parked as `unknown_call`. Kept
 * below the queue's `max_retries` (5), so the event is parked, never dead-lettered, for this.
 */
export const CALL_NOT_YET_KNOWN_MAX_ATTEMPTS = 5;

/**
 * A call event whose call is not known yet (see CALL_NOT_YET_KNOWN_MAX_ATTEMPTS): the queue tries
 * it again shortly. Nothing was applied and the raw row stays open.
 */
export class CallNotYetKnownError extends Error {
  constructor(readonly attempts: number) {
    super('the call this event belongs to is not known yet');
    this.name = 'CallNotYetKnownError';
  }
}

/**
 * Whether a call event whose call is not known may simply have come before it: an answer or a
 * hangup with no client state (an inbound call's own leg) that does not say it is inbound (Telnyx
 * leaves the direction out of these, so it cannot create the call). A start, or an event that says
 * it is inbound, already had its chance to create the call; one with a client state names a call
 * the API placed, which exists before any of its events. Those are parked at once.
 */
export function mayPrecedeItsCall(event: NormalizedCallEvent): boolean {
  const signal = event.signal.type;
  return (
    (signal === 'answered' || signal === 'hangup') &&
    event.clientState === null &&
    event.direction !== 'inbound'
  );
}

/**
 * Whether a call event whose call is still not known on its last try may be an inbound caller's
 * own hangup: a Telnyx hangup with no client state whose payload names no direction (Telnyx leaves
 * it out of the caller's leg's hangup, so normalize read it as outbound). Such a hangup is then
 * applied as inbound: the dialed number's owner gets the call as a missed call, by the same rule a
 * `call.initiated` follows (events/call-inbound.ts inboundOrg: a number the workspace owns by its
 * last sync, never one it only claimed or released), so its `call.initiated`, if it comes later
 * still, finds a call that has ended instead of creating one that rings until the stale-call
 * sweep. A hangup that says it is outgoing, that names a call the API placed, or whose leg's own
 * `call.initiated` said it was outgoing (startedOutgoing), never does.
 */
export function mayBeInboundCallersHangup(
  provider: string,
  body: unknown,
  event: NormalizedCallEvent,
): boolean {
  return (
    provider === 'telnyx' &&
    event.signal.type === 'hangup' &&
    event.clientState === null &&
    event.to !== '' &&
    telnyxCallLeg(body)?.direction === null
  );
}

/**
 * Whether this Telnyx leg's own `call.initiated` came in and said the leg was outgoing: a dial the
 * call guard blocked or could not trace, say. Its hangup names no direction either, but it is never
 * an inbound caller's, so mayBeInboundCallersHangup's reading must not apply to it. Only asked on
 * the last try of a hangup whose call is still unknown, so the unindexed body match stays rare.
 */
export async function startedOutgoing(db: Database, callControlId: string): Promise<boolean> {
  const started = JSON.stringify({
    data: {
      event_type: 'call.initiated',
      payload: { call_control_id: callControlId, direction: 'outgoing' },
    },
  });
  const [row] = await db
    .select({ id: providerEventRaw.id })
    .from(providerEventRaw)
    .where(
      and(
        eq(providerEventRaw.provider, 'telnyx'),
        sql`${providerEventRaw.body} @> ${started}::jsonb`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The wait before an event that failed unexpectedly is tried again, by delivery: soon at first, then
 * long enough to outlast a short outage (about 20 minutes over the queue's 5 retries).
 */
const FAILURE_RETRY_SECONDS = [2, 15, 60, 300, 900] as const;
/** A meter step's: short, as a call past its paid minutes must end soon. */
const METER_RETRY_SECONDS = [2, 5, 10, 20, 30] as const;

const retryDelay = (steps: readonly number[], attempts: number): number =>
  steps[Math.min(Math.max(1, attempts), steps.length) - 1] ?? 0;

/** The delay before the next try of a call event whose call is not known yet: 2, 4, 6... s. */
export const callNotYetKnownDelaySeconds = (attempts: number): number =>
  NOT_YET_KNOWN_RETRY_SECONDS * Math.max(1, attempts);

/**
 * One delivery of one raw provider event, from the queue or from the webhook fast path
 * (queue/fast-path.ts), which may run at the same time for the same row: every step below is safe
 * to run twice (the claim, the guard's own claim, the call handler's call row lock and its
 * call_event key, the inbound create's unique route).
 * 1. claim the row (attempts + 1) while it is pending or parked; a missing or final row is a no-op
 * 1a. an event kept for an extension goes back to the extensions (events/extension-event.ts)
 * 1b. the call guard: an outgoing call that dials an emergency number or that the API did not
 *    authorize is hung up and recorded here (events/call-guard.ts), and goes no further
 * 2. normalize the stored body; nothing to apply marks it ignored
 * 3. run the handler (calls or messages, or the ring leg handler for a leg an edition placed to
 *    ring a login for an inbound call: events/ring-leg.ts); parked records the reason, ignored
 *    marks the row final with nothing applied, processed commits with the handler's changes. A
 *    call event whose call is not known yet throws CallNotYetKnownError instead of parking, until
 *    its last allowed attempt. On that attempt a hangup that may be an inbound caller's own is
 *    applied as inbound (mayBeInboundCallersHangup) before it is parked
 * 4. run the handler's best-effort side effects after commit, through `runAfter` when given (the
 *    queue runs them in the background, in order per call), else awaited here
 */
export async function processRawEvent(
  db: Database,
  env: Env,
  rawEventId: string,
  deps: ConsumerDeps,
  runAfter?: RunAfter,
): Promise<Outcome> {
  const raw = await claimRawEvent(db, rawEventId);
  if (!raw) {
    const status = await rawEventStatus(db, rawEventId);
    if (status === undefined) logger.debug('queue.skipped_missing', { rawEventId });
    else logger.debug('queue.skipped_final', { rawEventId, status });
    return 'skipped';
  }
  if (isExtensionEvent(raw.eventType)) {
    await replayToExtensions(env, db, raw);
    return 'processed';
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
  // A leg an edition drives itself (a voicemail's): nothing for the core to apply or park.
  if (connectorOrgId === null && isDrivenLeg(env, raw.provider, raw.body)) {
    await markIgnored(db, rawEventId);
    logger.debug('queue.driven_leg', { rawEventId });
    return 'ignored';
  }
  const event = normalizerFor(raw.provider, env)?.normalize(raw.body) ?? null;
  if (event === null) {
    await markIgnored(db, rawEventId);
    logger.debug('queue.ignored', { rawEventId, provider: raw.provider });
    return 'ignored';
  }
  const fetchOpts = deps.fetch ? { fetch: deps.fetch } : {};
  // Only a shared URL carries the edition's own ring legs (the guard reads them the same way).
  const leg =
    event.kind === 'call' && connectorOrgId === null
      ? ringLegOf(env, raw.provider, raw.body, fetchOpts)
      : null;
  const ctx = { env, db, rawEventId, connectorOrgId };
  let result: HandlerResult =
    leg !== null && event.kind === 'call'
      ? await handleRingLegEvent(ctx, event, leg)
      : await dispatch(ctx, event);
  if (
    result.status === 'parked' &&
    result.reason === 'unknown_call' &&
    event.kind === 'call' &&
    leg === null &&
    mayPrecedeItsCall(event)
  ) {
    if (raw.attempts < CALL_NOT_YET_KNOWN_MAX_ATTEMPTS) {
      // Most likely the inbound call's own first event is still on its way: not parked yet.
      throw new CallNotYetKnownError(raw.attempts);
    }
    const callControlId = telnyxCallLeg(raw.body)?.callControlId;
    if (
      mayBeInboundCallersHangup(raw.provider, raw.body, event) &&
      callControlId !== undefined &&
      !(await startedOutgoing(db, callControlId))
    ) {
      // Its first event never made the call: the hangup records it, as a missed call.
      logger.info('call.inbound_from_hangup', { rawEventId });
      result = await dispatch(ctx, { ...event, direction: 'inbound' });
    }
  }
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
  const after = async () => {
    try {
      await result.after();
    } catch (error) {
      // Already committed: a side-effect failure must not re-run the event.
      logger.error('queue.after_failed', { rawEventId, error });
      reportError(error, { where: 'queue' });
    }
  };
  if (runAfter) runAfter(after);
  else await after();
  return 'processed';
}

/**
 * How many events of one batch run at once, each group on its own pooled connection (Hyperdrive
 * in front of Neon pools them again). With `max_concurrency` consumers (the Worker's queue
 * consumer setting) this bounds the queue's connections at QUEUE_PARALLEL_GROUPS x max_concurrency.
 */
export const QUEUE_PARALLEL_GROUPS = 4;

/** What the queue handler needs of its invocation: `waitUntil` for the side effects. */
export interface QueueContext {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * The order key of one message: events of one call (by the provider's call id, and a ring leg's
 * events by the call they ring for) share one key and run one after another, in queue order.
 * Mid-call meter steps are keyed by their call. Every other provider event (messages and their
 * receipts) shares one key, so they keep running one after another as before.
 */
type OrderKey = string;
const OTHER_EVENTS: OrderKey = 'other';

interface Item {
  msg: Message<QueueMessage>;
  key: OrderKey;
}

/** The stored provider and body of each raw event of the batch, in one query. */
async function storedBodies(
  db: Database,
  ids: string[],
): Promise<Map<string, { provider: string; eventType: string; body: unknown }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: providerEventRaw.id,
      provider: providerEventRaw.provider,
      eventType: providerEventRaw.eventType,
      body: providerEventRaw.body,
    })
    .from(providerEventRaw)
    .where(inArray(providerEventRaw.id, ids));
  return new Map(rows.map(({ id, ...row }) => [id, row]));
}

/** The call a stored event is about, as an order key, or null when it is not a call event. */
export function callKeyOf(env: Env, provider: string, body: unknown): OrderKey | null {
  const leg = ringLegOf(env, provider, body);
  if (leg !== null) return `call:${provider}:${leg.callerCallId}`;
  let event: ReturnType<NonNullable<ReturnType<typeof normalizerFor>>['normalize']> = null;
  try {
    event = normalizerFor(provider, env)?.normalize(body) ?? null;
  } catch {
    return null;
  }
  return event?.kind === 'call' ? `call:${provider}:${event.providerCallId}` : null;
}

async function orderKeys(
  db: Database,
  env: Env,
  messages: readonly Message<QueueMessage>[],
): Promise<Item[]> {
  const ids = messages.flatMap((msg) => {
    const id = isCallMeterMessage(msg.body) ? null : rawEventIdOf(msg.body);
    return id === null ? [] : [id];
  });
  const bodies = await storedBodies(db, ids);
  return messages.map((msg) => {
    const body: unknown = msg.body;
    if (isCallMeterMessage(body)) return { msg, key: `meter:${body.callId}` };
    const id = rawEventIdOf(body);
    const stored = id === null ? undefined : bodies.get(id);
    // On its own: copying a file must not hold up the messages behind it.
    if (stored && isExtensionEvent(stored.eventType)) return { msg, key: `ext:${id}` };
    const key = stored === undefined ? null : callKeyOf(env, stored.provider, stored.body);
    return { msg, key: key ?? OTHER_EVENTS };
  });
}

/** One queue message, acked or retried. Never throws. */
async function handleMessage(
  db: Database,
  env: Env,
  msg: Message<QueueMessage>,
  deps: ConsumerDeps,
  runAfter: RunAfter,
): Promise<void> {
  const body: unknown = msg.body;
  if (isCallMeterMessage(body)) {
    try {
      await runCallMeter(db, env, body, deps);
      msg.ack();
    } catch (error) {
      logger.error('call_meter.failed', { callId: body.callId, step: body.step, error });
      reportError(error, { where: 'call_meter' });
      msg.retry({ delaySeconds: retryDelay(METER_RETRY_SECONDS, msg.attempts) });
    }
    return;
  }
  const rawEventId = rawEventIdOf(body);
  if (rawEventId === null) {
    logger.error('queue.unknown_message', {});
    msg.ack();
    return;
  }
  try {
    await processRawEvent(db, env, rawEventId, deps, runAfter);
    msg.ack();
  } catch (error) {
    if (error instanceof MessageNotYetKnownError) {
      // Expected race, not a fault: not sent to Sentry.
      logger.warn('messaging.message_not_yet_known', { rawEventId });
      // The send that owns this receipt may not have stored its provider id yet.
      msg.retry({ delaySeconds: NOT_YET_KNOWN_RETRY_SECONDS });
    } else if (error instanceof RingCallNotYetKnownError) {
      // The same kind of race: the inbound call's own first event is not applied yet.
      logger.warn('call.ring_call_not_yet_known', { rawEventId });
      msg.retry({ delaySeconds: NOT_YET_KNOWN_RETRY_SECONDS });
    } else if (error instanceof CallNotYetKnownError) {
      // The same race for the call's own leg: its hangup or answer beat its first event.
      logger.warn('call.not_yet_known', { rawEventId, attempts: error.attempts });
      msg.retry({ delaySeconds: callNotYetKnownDelaySeconds(error.attempts) });
    } else {
      logger.error('queue.process_failed', { rawEventId, error });
      reportError(error, { where: 'queue' });
      msg.retry({ delaySeconds: retryDelay(FAILURE_RETRY_SECONDS, msg.attempts) });
    }
  }
}

/**
 * Applies queued provider events and runs mid-call meter steps (events/call-meter.ts). Parked,
 * ignored and replayed messages are acked. A receipt whose message is not yet known, and a call
 * event (or a ring leg's event) whose call is not yet known, retry after a short delay; any other
 * unexpected error retries that message after a growing wait (the queue's max_retries then
 * dead-letters it, and the `provider-event-recovery` cron job tries it again later). Logs carry ids, never the event body.
 *
 * A batch runs concurrently, grouped by OrderKey: the events of one call run one after another in
 * batch order, different calls run side by side, at most QUEUE_PARALLEL_GROUPS at once on a pool
 * of as many connections (each tenant transaction checks out its own connection and sets its
 * tenant locally, so row-level security holds). The side effects after commit (realtime, push,
 * transcription, allowance) run in `ctx.waitUntil` after the handler returns, in order per group,
 * on the same pool, which closes once they are done. Without a `ctx` (tests) they are awaited.
 */
export async function handleProviderEvents(
  batch: MessageBatch<QueueMessage>,
  env: Env,
  deps: ConsumerDeps = {},
  ctx?: QueueContext,
): Promise<void> {
  configureLogging({ appEnv: env.APP_ENV });
  const { db, close } = createDb(connectionString(env), { max: QUEUE_PARALLEL_GROUPS });
  const afterChains: Promise<void>[] = [];
  try {
    const items = await orderKeys(db, env, batch.messages).catch((error: unknown) => {
      // Ordering is best effort: unreadable bodies run one after another, as before.
      logger.warn('queue.order_keys_failed', { error });
      return batch.messages.map((msg) => ({ msg, key: OTHER_EVENTS }));
    });
    const groups = new Map<OrderKey, Item[]>();
    for (const item of items) {
      const group = groups.get(item.key);
      if (group) group.push(item);
      else groups.set(item.key, [item]);
    }
    const pending = [...groups.values()];
    const runGroups = async () => {
      for (let group = pending.shift(); group !== undefined; group = pending.shift()) {
        // The side effects of one call run in its events' order: ringing is never sent after ended.
        let chain: Promise<void> = Promise.resolve();
        const runAfter: RunAfter = (after) => {
          chain = chain.then(after);
        };
        for (const { msg } of group) await handleMessage(db, env, msg, deps, runAfter);
        afterChains.push(chain);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(QUEUE_PARALLEL_GROUPS, pending.length) }, runGroups),
    );
  } catch (error) {
    await finish(afterChains, close);
    throw error;
  }
  const done = finish(afterChains, close);
  if (ctx) {
    try {
      ctx.waitUntil(done);
      return;
    } catch {
      // No usable execution context: wait for them here.
    }
  }
  await done;
}

/** Waits for every group's side effects (none throws), then closes the pool. */
async function finish(chains: Promise<void>[], close: () => Promise<void>): Promise<void> {
  await Promise.allSettled(chains);
  await close().catch((error: unknown) => logger.warn('db.close_failed', { error }));
}

/** The raw event id of a provider-event message, or null for anything else. */
export function rawEventIdOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const id = (body as { rawEventId?: unknown }).rawEventId;
  return typeof id === 'string' && id !== '' ? id : null;
}
