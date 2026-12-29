import {
  applyCallSignal,
  type CallState,
  callCostMicros,
  isTerminal,
  VOICE_RATE_MICROS_PER_MINUTE,
} from '@knoqra/core';
import {
  auditEvent,
  type CallRow,
  call,
  callEvent,
  callRoute,
  type Tx,
  voicemail,
} from '@knoqra/db';
import type { NormalizedCallEvent } from '@knoqra/providers';
import { and, eq, isNull } from 'drizzle-orm';
import { type CallJson, callJsonById } from '../lib/call-json';
import { includedCallOf } from '../lib/included-usage';
import { logger } from '../lib/logger';
import { type CallBilling, NO_PLATFORM_FEE } from '../lib/pricing';
import { holdFirstBlock } from '../services/call-hold';
import {
  chargePlatformFee,
  ensureWallet,
  settleCallHolds,
  type WalletSummary,
  walletSummary,
} from '../services/ledger';
import { endedCallTitle, insertCallTimeline, voicemailTitle } from './call-timeline';
import { markProcessed } from './raw-event';

/** Provider-supplied text is stored, never trusted for size. */
const MAX_TRANSCRIPT_LENGTH = 4000;

/** call_event.signal of the synthetic answer inferred from a billed hangup (ruling R17). */
export const ANSWERED_INFERRED = 'answered_inferred';

export interface VoicemailJson {
  id: string;
  callId: string;
  contact: CallJson['contact'];
  fromE164: string;
  durationSeconds: number;
  transcript: string | null;
  listenedAt: string | null;
  createdAt: string;
}

export type Applied =
  | { kind: 'parked'; reason: string }
  | { kind: 'replay' }
  | {
      kind: 'applied';
      callId: string;
      userId: string;
      ended: boolean;
      call: CallJson;
      wallet: WalletSummary | null;
      voicemail: VoicemailJson | null;
      provider: string;
      /** The provider's id for the call, once an event has bound one. */
      providerCallId: string | null;
      /** The stored state before and after this event, or null when it did not change. */
      transition: { from: CallState; to: CallState } | null;
    };

export const parked = (reason: string): Applied => ({ kind: 'parked', reason });

/**
 * Billing (ruling R7): whole seconds from answered_at to ended_at, rounded up. The provider's own
 * figure is used only when it sent one and the call was answered. A call that never connected
 * bills 0, which releases the hold.
 */
export function billableSecondsOf(
  answeredAt: Date | null,
  endedAt: Date,
  reported: number | null,
): number {
  if (answeredAt === null) return 0;
  if (reported !== null) return reported;
  return Math.max(0, Math.ceil((endedAt.getTime() - answeredAt.getTime()) / 1000));
}

const NOT_YET_CONNECTED: readonly CallState[] = ['queued', 'initiating', 'ringing'];

/**
 * Ruling R17: provider evidence of a connection wins. A hangup that reports billed seconds for a
 * call not yet connected (its answer is late or lost) implies the answer at ended_at − billed.
 * A hangup without a billed figure (Telnyx) infers nothing.
 */
export function inferredAnswerAt(
  state: CallState,
  event: NormalizedCallEvent,
  endedAt: Date,
): Date | null {
  if (event.signal.type !== 'hangup' || !NOT_YET_CONNECTED.includes(state)) return null;
  if (event.billableSeconds === null || event.billableSeconds <= 0) return null;
  return new Date(endedAt.getTime() - event.billableSeconds * 1000);
}

const signalName = (event: NormalizedCallEvent): string =>
  event.signal.type === 'hangup' ? `hangup:${event.signal.cause}` : event.signal.type;

/**
 * Binds the event's provider call id to an unbound call, or says why it cannot: the call is already
 * bound to another id, or the id already routes to a different call.
 */
async function bindOrMismatch(
  tx: Tx,
  row: CallRow,
  providerCallId: string,
): Promise<'ok' | 'call_id_mismatch'> {
  if (row.providerCallId !== null) {
    return row.providerCallId === providerCallId ? 'ok' : 'call_id_mismatch';
  }
  const [owner] = await tx
    .select({ callId: callRoute.callId })
    .from(callRoute)
    .where(and(eq(callRoute.provider, row.provider), eq(callRoute.providerCallId, providerCallId)))
    .limit(1);
  if (owner && owner.callId !== row.id) return 'call_id_mismatch';
  await tx.update(call).set({ providerCallId }).where(eq(call.id, row.id));
  await tx
    .update(callRoute)
    .set({ providerCallId })
    .where(and(eq(callRoute.clientState, row.clientState), isNull(callRoute.providerCallId)));
  return 'ok';
}

/**
 * Applies one call event to a call, inside the tenant transaction, with the call row locked.
 * The call_event insert is the idempotency gate: a conflict means this raw event was already
 * applied, and nothing else changes.
 */
export async function applyToCall(
  tx: Tx,
  rawEventId: string,
  event: NormalizedCallEvent,
  callId: string,
  billing: CallBilling = NO_PLATFORM_FEE,
): Promise<Applied> {
  const row = await lockCall(tx, callId);
  if (!row) return parked('unknown_call');
  if ((await bindOrMismatch(tx, row, event.providerCallId)) !== 'ok') {
    return parked('call_id_mismatch');
  }
  return applyToLockedCall(tx, row, rawEventId, event, signalName(event), billing);
}

/** The call row, locked FOR UPDATE until the tenant transaction ends. */
export async function lockCall(tx: Tx, callId: string): Promise<CallRow | undefined> {
  const [row] = await tx.select().from(call).where(eq(call.id, callId)).limit(1).for('update');
  return row;
}

/**
 * The shared apply path for a call already locked by `lockCall`: provider events and the
 * stale-call sweep both end calls here, so state, call_event, settlement, timeline and the
 * after-commit fan-out match. `signal` is the call_event label.
 */
export async function applyToLockedCall(
  tx: Tx,
  row: CallRow,
  rawEventId: string,
  event: NormalizedCallEvent,
  signal: string,
  billing: CallBilling = NO_PLATFORM_FEE,
): Promise<Applied> {
  const occurredAt = new Date(event.occurredAt);
  const answeredAt = inferredAnswerAt(row.state, event, occurredAt);
  const base: CallRow = answeredAt === null ? row : { ...row, state: 'connected', answeredAt };
  const { next, changed } = applyCallSignal(base.state, event.signal);
  const [logged] = await tx
    .insert(callEvent)
    .values({
      organizationId: row.organizationId,
      callId: row.id,
      rawEventId,
      signal,
      stateBefore: base.state,
      stateAfter: next,
      occurredAt,
    })
    .onConflictDoNothing({ target: [callEvent.callId, callEvent.rawEventId] })
    .returning({ id: callEvent.id });
  if (!logged) {
    await markProcessed(tx, rawEventId, row.organizationId);
    return { kind: 'replay' };
  }
  if (answeredAt !== null) {
    await tx.insert(callEvent).values({
      organizationId: row.organizationId,
      callId: row.id,
      rawEventId: `${rawEventId}:${ANSWERED_INFERRED}`,
      signal: ANSWERED_INFERRED,
      stateBefore: row.state,
      stateAfter: 'connected',
      occurredAt: answeredAt,
    });
  }
  if (event.signal.type === 'answered' && isTerminal(row.state)) {
    // Reconciliation (M4) covers any billing this misses.
    logger.warn('call.late_answer', { callId: row.id, rawEventId });
  }
  return applyChanges(tx, rawEventId, event, row, base, { next, changed, occurredAt }, billing);
}

interface Transition {
  next: CallState;
  changed: boolean;
  occurredAt: Date;
}

async function applyChanges(
  tx: Tx,
  rawEventId: string,
  event: NormalizedCallEvent,
  row: CallRow,
  base: CallRow,
  { next, changed, occurredAt }: Transition,
  billing: CallBilling,
): Promise<Applied> {
  const ended = changed && isTerminal(next);
  const providerAnswer: ProviderAnswer =
    changed && next === 'connected' && row.direction === 'inbound' && !holdsMinutes(row)
      ? await holdProviderAnswer(tx, row, billing)
      : {};
  // A call that holds minutes (on the wallet, or included ones) is settled when it ends, and so is
  // every answered call: an inbound call answered at the provider can end holding nothing (its
  // billed hangup came before its answer, or the wallet refused its first block).
  const settled = ended && (holdsMinutes(row) || base.answeredAt !== null);
  const ending = ended ? await endingOf(tx, base, event, occurredAt, settled, billing) : null;
  if (changed) {
    await tx
      .update(call)
      .set({
        state: next,
        ...(base.answeredAt !== row.answeredAt ? { answeredAt: base.answeredAt } : {}),
        ...(next === 'connected' ? { answeredAt: occurredAt } : {}),
        ...providerAnswer,
        ...(ending === null ? {} : ending.columns),
      })
      .where(eq(call.id, row.id));
  }
  if (settled && ending !== null) {
    await settle(tx, row, ending.columns.costMicros);
    // The terminal transition happens once per call (under the row lock), and the fee's key
    // makes a second charge impossible anyway. Included minutes carry no fee.
    await chargePlatformFee(tx, {
      orgId: row.organizationId,
      callId: row.id,
      billableSeconds: ending.walletMinutes * 60,
      ratePerMinute: billing.platformFeeMicrosPerMinute,
    });
  }
  const isVoicemail = event.voicemail !== null && row.direction === 'inbound';
  if (ending !== null && row.contactId !== null && !isVoicemail) {
    const title = endedCallTitle({
      direction: row.direction,
      state: next,
      answered: base.answeredAt !== null,
      billableSeconds: ending.columns.billableSeconds,
    });
    await insertCallTimeline(tx, row, row.contactId, title, occurredAt);
  }
  const vm =
    isVoicemail && event.voicemail
      ? await insertVoicemail(tx, row, event.voicemail, occurredAt)
      : null;
  await markProcessed(tx, rawEventId, row.organizationId);

  const callJson = await callJsonById(tx, row.id);
  // The wallet changes when the call settles, and when a provider answer holds its first block on
  // it. No Desk asked for that hold (the answer API's caller refreshes its own wallet), so the
  // summary goes out over realtime after commit, or every Desk shows a stale available balance.
  const heldOnWallet = providerAnswer.reservationId != null;
  const wallet =
    settled || heldOnWallet
      ? await walletSummary(
          tx,
          await ensureWallet(tx, row.organizationId, { starterCredit: false }),
          new Date(),
          billing,
        )
      : null;
  return {
    kind: 'applied',
    callId: row.id,
    userId: row.userId,
    ended,
    call: callJson,
    wallet,
    voicemail: vm === null ? null : { ...vm, contact: callJson.contact },
    provider: row.provider,
    providerCallId: row.providerCallId ?? (event.providerCallId || null),
    transition: next === row.state ? null : { from: row.state, to: next },
  };
}

/** Whether the call holds minutes: on the wallet, or included ones. */
const holdsMinutes = (row: Pick<CallRow, 'reservationId' | 'paidMinutes'>): boolean =>
  row.reservationId !== null || row.paidMinutes !== null;

type ProviderAnswer = Partial<
  Pick<CallRow, 'reservationId' | 'paidMinutes' | 'cutoffReason' | 'cutoffAt'>
>;

/**
 * An inbound call that connects holding nothing was answered at the provider without the answer
 * API (the telephony SDK can answer a ringing call by itself). Its first block is held here, under
 * the call row lock, by the answer API's rules: the included minutes first, then the wallet at the
 * flat voice rate. When the wallet refuses, nothing is held and the call is marked for a cut-off
 * now: the meter tries once more, else hangs it up (events/call-meter.ts). Either way an audit row
 * with no actor records the answer.
 */
async function holdProviderAnswer(
  tx: Tx,
  row: CallRow,
  billing: CallBilling,
): Promise<ProviderAnswer> {
  await ensureWallet(tx, row.organizationId, { starterCredit: false });
  const held = await holdFirstBlock(tx, billing, {
    included: includedCallOf(row),
    priceMicrosPerMinute: VOICE_RATE_MICROS_PER_MINUTE,
    actorUserId: null,
  });
  await tx.insert(auditEvent).values({
    organizationId: row.organizationId,
    actorUserId: null,
    entityType: 'call',
    entityId: row.id,
    action: 'call.answer',
    outcome: held.kind === 'held' ? 'allowed' : 'denied',
    // Ids, enums and counts only: never a phone number.
    metadata: {
      via: 'provider',
      spend: held.decision.reason,
      ...(held.kind === 'held' ? { includedMinutes: held.includedMinutes } : {}),
    },
  });
  if (held.kind === 'held') {
    return { reservationId: held.reservationId, paidMinutes: held.paidMinutes };
  }
  logger.warn('call.provider_answer_refused', { callId: row.id, reason: held.decision.reason });
  return {
    cutoffReason: held.decision.reason === 'stop_cap' ? 'stop_cap' : 'insufficient_funds',
    cutoffAt: new Date(),
  };
}

/**
 * The call's end: billed per started minute. When the call is settled, the included minutes (an
 * edition's, none in the core) cover its first billed minutes, up to what it held of them, and the
 * rest is charged to the wallet at the price fixed when it was authorized (the flat voice rate for
 * calls without one). An answered call that holds nothing takes its included minutes now, so they
 * still go first. The provider's estimated cost covers every billed minute, for reconciliation.
 */
async function endingOf(
  tx: Tx,
  base: CallRow,
  event: NormalizedCallEvent,
  endedAt: Date,
  settled: boolean,
  billing: CallBilling,
) {
  const billableSeconds = billableSecondsOf(base.answeredAt, endedAt, event.billableSeconds);
  const billedMinutes = Math.ceil(billableSeconds / 60);
  if (settled && billedMinutes > 0 && !holdsMinutes(base)) {
    await billing.included.holdCallMinutes(tx, includedCallOf(base), {
      minutes: billedMinutes,
      fromPaidMinutes: 0,
    });
  }
  const includedMinutes = settled
    ? await billing.included.settleCallMinutes(tx, {
        orgId: base.organizationId,
        callId: base.id,
        billedMinutes,
      })
    : 0;
  const walletMinutes = billedMinutes - includedMinutes;
  if (!Number.isSafeInteger(walletMinutes) || walletMinutes < 0) {
    throw new Error('included minutes exceed the billed minutes');
  }
  const providerRate = base.providerCostMicrosPerMinute;
  return {
    walletMinutes,
    columns: {
      endedAt,
      hangupCause: event.signal.type === 'hangup' ? event.signal.cause : null,
      billableSeconds,
      costMicros: callCostMicros(
        walletMinutes * 60,
        base.priceMicrosPerMinute ?? VOICE_RATE_MICROS_PER_MINUTE,
      ),
      providerCostMicros:
        providerRate === null ? null : callCostMicros(billableSeconds, providerRate),
    },
  };
}

/**
 * Settles the call's wallet holds once: the first with the whole wallet cost (callSettleKey), the
 * others released. If the reservation was already closed another way, the ledger returns that
 * close unchanged; the mismatch is logged (ids and kinds only) and processing continues.
 */
async function settle(tx: Tx, row: CallRow, costMicros: number): Promise<void> {
  const entry = await settleCallHolds(tx, {
    orgId: row.organizationId,
    callId: row.id,
    reservationId: row.reservationId,
    costMicros,
  });
  if (entry === null) return;
  const expectedKind = costMicros === 0 ? 'release' : 'capture';
  const sameAmount = expectedKind === 'release' || entry.balanceDeltaMicros === -costMicros;
  if (entry.kind !== expectedKind || !sameAmount) {
    logger.warn('ledger.settle_mismatch', {
      callId: row.id,
      reservationId: entry.reservationId,
      entryId: entry.id,
      expectedKind,
      actualKind: entry.kind,
    });
  }
}

async function insertVoicemail(
  tx: Tx,
  row: CallRow,
  vm: NonNullable<NormalizedCallEvent['voicemail']>,
  occurredAt: Date,
): Promise<Omit<VoicemailJson, 'contact'> | null> {
  const transcript = vm.transcript === null ? null : vm.transcript.slice(0, MAX_TRANSCRIPT_LENGTH);
  const [created] = await tx
    .insert(voicemail)
    .values({
      organizationId: row.organizationId,
      callId: row.id,
      contactId: row.contactId,
      fromE164: row.fromE164,
      durationSeconds: vm.durationSeconds,
      transcript,
      recordingKey: vm.recordingKey ?? null,
    })
    .onConflictDoNothing({ target: voicemail.callId })
    .returning();
  if (!created) return null;
  if (row.contactId !== null) {
    const title = voicemailTitle(vm.durationSeconds);
    await insertCallTimeline(tx, row, row.contactId, title, occurredAt);
  }
  return {
    id: created.id,
    callId: created.callId,
    fromE164: created.fromE164,
    durationSeconds: created.durationSeconds,
    transcript: created.transcript,
    listenedAt: null,
    createdAt: created.createdAt.toISOString(),
  };
}
