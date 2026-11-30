import { CALL_RESERVE_MINUTES, callHoldMicros, type SpendDecision } from '@knoqra/core';
import type { Tx } from '@knoqra/db';
import type { IncludedCall } from '../lib/included-usage';
import type { CallBilling } from '../lib/pricing';
import { holdCallMinutesUpTo, reserve } from './ledger';

/**
 * The first block of minutes a call holds: by the answer API and the dial API (services/calls.ts),
 * and by the provider event pipeline for an inbound call answered without the answer API
 * (events/call-apply.ts). One key per call, so a call never holds its first block twice.
 */
export const callReserveKey = (callId: string): string => `call:${callId}:reserve`;

/** The spend decision of a call whose first block the included minutes cover whole. */
const INCLUDED_DECISION: SpendDecision = { outcome: 'ok', reason: 'ok' };

export interface FirstBlock {
  kind: 'held';
  /** The wallet hold, or null when the wallet holds nothing of the block. */
  reservationId: string | null;
  decision: SpendDecision;
  includedMinutes: number;
  /** Billed minutes the block's holds cover: included plus the wallet's. */
  paidMinutes: number;
}

/** The wallet cannot hold the block and no included minutes cover any of it: nothing was held. */
export interface FirstBlockRefused {
  kind: 'refused';
  decision: SpendDecision;
}

/**
 * Holds a call's first block of minutes: the included minutes first (an edition's; the core has
 * none), then the wallet for the rest at the call's price plus the platform fee.
 *
 * - No included minutes: the wallet holds the whole block or the call is refused (as always).
 * - Some included minutes: the wallet holds as many of the rest as the spend rules allow, none
 *   included, so the call starts on its included minutes even from an empty wallet; the mid-call
 *   meter then extends it or cuts it off like any call. A block covered whole needs no wallet hold.
 *
 * Refused only in the first case, when no included hold was taken, so a refusal leaves nothing
 * held. Runs in the caller's transaction with the call row locked.
 */
export async function holdFirstBlock(
  tx: Tx,
  billing: CallBilling,
  input: { included: IncludedCall; priceMicrosPerMinute: number; actorUserId: string | null },
): Promise<FirstBlock | FirstBlockRefused> {
  const { orgId, callId } = input.included;
  const includedMinutes = Math.min(
    CALL_RESERVE_MINUTES,
    await billing.included.holdCallMinutes(tx, input.included, {
      minutes: CALL_RESERVE_MINUTES,
      fromPaidMinutes: 0,
    }),
  );
  const walletMinutes = CALL_RESERVE_MINUTES - includedMinutes;
  if (walletMinutes === 0) {
    return {
      kind: 'held',
      reservationId: null,
      decision: INCLUDED_DECISION,
      includedMinutes,
      paidMinutes: CALL_RESERVE_MINUTES,
    };
  }
  if (includedMinutes === 0) {
    const reserved = await reserve(tx, {
      orgId,
      amountMicros: callHoldMicros(input.priceMicrosPerMinute, billing.platformFeeMicrosPerMinute),
      idempotencyKey: callReserveKey(callId),
      refType: 'call',
      refId: callId,
      actorUserId: input.actorUserId,
    });
    if ('refused' in reserved) return { kind: 'refused', decision: reserved.refused };
    return {
      kind: 'held',
      reservationId: reserved.entry.id,
      decision: reserved.decision,
      includedMinutes: 0,
      paidMinutes: CALL_RESERVE_MINUTES,
    };
  }
  const held = await holdCallMinutesUpTo(tx, {
    orgId,
    callId,
    idempotencyKey: callReserveKey(callId),
    perMinuteMicros: input.priceMicrosPerMinute + billing.platformFeeMicrosPerMinute,
    maxMinutes: walletMinutes,
    actorUserId: input.actorUserId,
    note: 'Call minutes past the included ones',
  });
  if (held.kind === 'refused') {
    return {
      kind: 'held',
      reservationId: null,
      decision: INCLUDED_DECISION,
      includedMinutes,
      paidMinutes: includedMinutes,
    };
  }
  return {
    kind: 'held',
    reservationId: held.entry.id,
    decision: INCLUDED_DECISION,
    includedMinutes,
    paidMinutes: includedMinutes + held.minutes,
  };
}
