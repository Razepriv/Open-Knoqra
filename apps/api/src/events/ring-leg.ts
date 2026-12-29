import { type CallState, type HangupCause, isTerminal } from '@knoqra/core';
import { call, callRoute, withTenant } from '@knoqra/db';
import type { NormalizedCallEvent } from '@knoqra/providers';
import { and, eq } from 'drizzle-orm';
import type { RingLeg } from '../extensions';
import { logger } from '../lib/logger';
import { callBillingOf } from '../lib/pricing';
import { reportError } from '../observability/report';
import { type Applied, applyToLockedCall, lockCall } from './call-apply';
import { endWith } from './call-guard';
import { fanOutApplied } from './call-handler';
import { FOREIGN_CONNECTION, mayApplyTo } from './connector-guard';
import { markProcessed } from './raw-event';
import type { HandlerContext, HandlerResult } from './registry';

/**
 * A ring leg's event that came before the inbound call it rings for is known (that call's own
 * first event is still on its way through the queue): the queue tries it again shortly.
 */
export class RingCallNotYetKnownError extends Error {
  constructor() {
    super('the inbound call this leg rings for is not known yet');
    this.name = 'RingCallNotYetKnownError';
  }
}

/** The call has not connected yet: the end of the leg that rings it is the call's end. */
const NOT_YET_CONNECTED: readonly CallState[] = ['queued', 'initiating', 'ringing'];

interface CallerRoute {
  orgId: string;
  callId: string;
}

/**
 * One event of a leg an edition placed to ring a workspace's login for an inbound call
 * (ApiExtension.ringLeg). The leg stands for the inbound call it rings, the caller's call:
 * - its answer connects that call (the caller's own leg may report no answer of its own);
 * - its end before any answer (nobody answered in time, the login declined, the caller left) ends
 *   the caller's leg too, which the provider would otherwise keep waiting, or hands the caller to
 *   the edition's RingLeg.missCaller (a voicemail), and records the call with that cause: a missed
 *   call. Once the call is connected, the caller's own leg ends it, as
 *   for any inbound call; the caller's leg is still ended here, in case the provider kept it;
 * - its start changes nothing.
 * Every event is recorded in the caller's call's workspace. Before that call is known, the event
 * is retried (RingCallNotYetKnownError); the caller's leg is ended first all the same.
 */
export async function handleRingLegEvent(
  ctx: HandlerContext,
  event: NormalizedCallEvent,
  leg: RingLeg,
): Promise<HandlerResult> {
  const route = await callerRoute(ctx, event.provider, leg.callerCallId);
  if (route !== null && !mayApplyTo(ctx, route.orgId)) return FOREIGN_CONNECTION;
  if (event.signal.type === 'hangup') await endCaller(ctx, route, leg, event.signal.cause);
  if (route === null) throw new RingCallNotYetKnownError();
  const applied = await withTenant(ctx.db, route.orgId, async (tx): Promise<Applied | null> => {
    const row = await lockCall(tx, route.callId);
    if (row?.direction !== 'inbound' || !standsFor(event, row.state)) {
      await markProcessed(tx, ctx.rawEventId, route.orgId);
      return null;
    }
    const callerEvent: NormalizedCallEvent = {
      ...event,
      providerCallId: leg.callerCallId,
      clientState: null,
      direction: 'inbound',
    };
    return applyToLockedCall(
      tx,
      row,
      ctx.rawEventId,
      callerEvent,
      ringSignalName(event),
      callBillingOf(ctx.env),
    );
  });
  if (applied?.kind !== 'applied') return { status: 'processed', after: async () => undefined };
  return {
    status: 'processed',
    after: () => fanOutApplied(ctx.env, route.orgId, applied, ctx.db),
  };
}

/** Whether the leg's event changes the caller's call: its answer, or its end before one. */
function standsFor(event: NormalizedCallEvent, state: CallState): boolean {
  if (event.signal.type === 'answered') return true;
  return event.signal.type === 'hangup' && NOT_YET_CONNECTED.includes(state);
}

/** The call_event label: the leg's own signal, marked as the ring leg's. */
const ringSignalName = (event: NormalizedCallEvent): string =>
  event.signal.type === 'hangup'
    ? `ring:hangup:${event.signal.cause}`
    : `ring:${event.signal.type}`;

/** The inbound call the leg rings for, by the caller's leg's own provider id. */
async function callerRoute(
  ctx: HandlerContext,
  provider: string,
  callerCallId: string,
): Promise<CallerRoute | null> {
  const [route] = await ctx.db
    .select({ orgId: callRoute.organizationId, callId: callRoute.callId })
    .from(callRoute)
    .where(and(eq(callRoute.provider, provider), eq(callRoute.providerCallId, callerCallId)))
    .limit(1);
  return route ?? null;
}

/**
 * Ends the caller's leg, unless its call has already ended or is not an inbound call (a ring leg
 * only ever rings for one: it never ends anyone's outbound call). A leg that already ended counts
 * as done; a failure worth retrying throws, so the queue retries the event. When nobody answered
 * and the edition has a way to take the call instead (RingLeg.missCaller, such as a voicemail),
 * that runs instead of the hang-up: a hang-up before any answer reaches the caller's network as a
 * temporary failure, which some carriers dial again.
 */
async function endCaller(
  ctx: HandlerContext,
  route: CallerRoute | null,
  leg: RingLeg,
  cause: HangupCause,
): Promise<void> {
  // A leg that ended normally may have been answered (and hung up) first: never a missed caller.
  let unanswered = cause !== 'normal';
  if (route !== null) {
    const [row] = await withTenant(ctx.db, route.orgId, (tx) =>
      tx
        .select({ state: call.state, direction: call.direction })
        .from(call)
        .where(eq(call.id, route.callId))
        .limit(1),
    );
    if (row !== undefined && (isTerminal(row.state) || row.direction !== 'inbound')) return;
    unanswered = unanswered && (row === undefined || NOT_YET_CONNECTED.includes(row.state));
  }
  if (leg.missCaller !== undefined && unanswered && cause !== 'canceled') {
    await leg.missCaller(cause, { db: ctx.db, orgId: route?.orgId ?? null });
    return;
  }
  const ended = await endWith(() => leg.endCaller(), leg.callerCallId);
  if (ended.kind === 'refused') {
    logger.error('call.ring_caller_hangup_refused', {
      rawEventId: ctx.rawEventId,
      status: ended.status,
      code: ended.code,
    });
    reportError(new Error(`call.ring_caller_hangup_refused ${ended.status}`), {
      where: 'ring_leg',
    });
  }
}
