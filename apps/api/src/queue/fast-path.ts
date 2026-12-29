import { emergencyCode } from '@knoqra/core';
import { createDb } from '@knoqra/db';
import { telnyxOutboundStart } from '@knoqra/providers';
import { connectionString, type Env } from '../env';
import { RingCallNotYetKnownError } from '../events/ring-leg';
import { logger } from '../lib/logger';
import { reportError } from '../observability/report';
import { CallNotYetKnownError, callKeyOf, type Outcome, processRawEvent } from './consumer';

/** Providers whose call events the webhook applies at once (the fake provider stays queued). */
const FAST_PROVIDERS: readonly string[] = ['telnyx', 'plivo'];

/**
 * When a call event's call is not known yet (its hangup or answer beat its `call.initiated`, which
 * is being applied by its own delivery right now), the fast path waits this long and tries once
 * more before it leaves the event to the queue.
 */
export const FAST_PATH_RETRY_MS = 750;

export interface FastPathDeps {
  waitUntil: (promise: Promise<unknown>) => void;
  /** Tests only: no network in tests. */
  fetch?: typeof fetch;
  /** Tests only: the pause before the second try. */
  sleep?: (ms: number) => Promise<void>;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether the stored event is a call event the fast path applies. */
export function isFastCallEvent(env: Env, provider: string, body: unknown): boolean {
  if (!FAST_PROVIDERS.includes(provider)) return false;
  // An emergency dial is the emergency fast path's (routes/webhooks.ts) and the queue's guard's.
  const start = provider === 'telnyx' ? telnyxOutboundStart(body) : null;
  if (start !== null && emergencyCode(start.to) !== null) return false;
  return callKeyOf(env, provider, body) !== null;
}

/**
 * The call fast path (`afterStore` of the webhook routes): once a call event (initiated, answered,
 * hangup, a ring leg's event) is stored and queued, it is applied at once in `waitUntil`, after
 * the response, through the queue's own `processRawEvent`, so the call row exists and ends within
 * a second of the provider's event, whatever the queue's lag. Every other event returns at once.
 * Never throws.
 *
 * The queue stays the backstop and may run the same row at the same time: a row this path made
 * final is skipped there, a replay is a no-op (the call_event key), and a concurrent first create
 * of an inbound call resolves to the winner's call. Whatever this path could not do (its call not
 * known yet after one more try, a failure) the queue does, with its retries.
 */
export function callEventFastPath(
  env: Env,
  provider: string,
  deps: FastPathDeps,
): (stored: { rawEventId: string; body: unknown }) => void {
  return ({ rawEventId, body }) => {
    if (!isFastCallEvent(env, provider, body)) return;
    const task = applyNow(env, rawEventId, deps);
    try {
      deps.waitUntil(task);
    } catch {
      // No execution context: the task still runs, unawaited.
    }
  };
}

/** Applies one stored call event now; the outcome, or null when the queue is left to do it. */
export async function applyNow(
  env: Env,
  rawEventId: string,
  deps: Pick<FastPathDeps, 'fetch' | 'sleep'> = {},
): Promise<Outcome | null> {
  const { db, close } = createDb(connectionString(env));
  const consumerDeps = deps.fetch ? { fetch: deps.fetch } : {};
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const outcome = await processRawEvent(db, env, rawEventId, consumerDeps);
        logger.debug('call.fast_path', { rawEventId, outcome, attempt });
        return outcome;
      } catch (error) {
        const notYetKnown =
          error instanceof CallNotYetKnownError || error instanceof RingCallNotYetKnownError;
        if (!notYetKnown || attempt >= 2) throw error;
        await (deps.sleep ?? sleepFor)(FAST_PATH_RETRY_MS);
      }
    }
  } catch (error) {
    if (error instanceof CallNotYetKnownError || error instanceof RingCallNotYetKnownError) {
      logger.info('call.fast_path_left_to_queue', { rawEventId });
    } else {
      logger.warn('call.fast_path_failed', { rawEventId, error });
      reportError(error, { where: 'call_fast_path' });
    }
    return null;
  } finally {
    await close().catch((error: unknown) => logger.warn('db.close_failed', { error }));
  }
}
