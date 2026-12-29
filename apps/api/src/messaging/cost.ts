import type { MessagingChannel, SpendDecision } from '@knoqra/core';
import { ledgerEntry, type Tx } from '@knoqra/db';
import { and, eq } from 'drizzle-orm';
import type { Env } from '../env';
import { type IncludedUsage, includedUsageOf } from '../lib/included-usage';
import { logger } from '../lib/logger';
import { type MessagePriceCategory, messagePriceMicros } from '../lib/message-pricing';
import { grantsStarterCredit } from '../lib/voice-provider';
import { ensureWallet, reserve, settleReservation } from '../services/ledger';

export type MessageCostRefusal = Extract<
  SpendDecision['reason'],
  'insufficient_funds' | 'stop_cap'
>;

export const messageReserveKey = (messageId: string): string => `message:${messageId}:reserve`;
export const messageCaptureKey = (messageId: string): string => `message:${messageId}:capture`;
export const messageReleaseKey = (messageId: string): string => `message:${messageId}:release`;

export interface MessageReserveInput {
  orgId: string;
  /** Null for an automatic send (a keyword reply). */
  actorUserId: string | null;
  channel: MessagingChannel;
  messageId: string;
  /** The sender the message goes out on: decides the development starter credit. */
  provider: 'fake' | 'telnyx';
  /** The recipient's number: an edition's included texts and prices may depend on it. */
  toE164: string;
  /** What the message is charged as; unset when it is not known (the flat rate applies). */
  category?: MessagePriceCategory | null;
}

export type MessageReserveResult =
  | { ok: true; decision: SpendDecision }
  | { ok: false; reason: MessageCostRefusal };

/**
 * The spend seam of the send path. Called inside the send transaction after gating and before the
 * message row is written; a refusal means nothing is written and the provider is never called.
 */
export interface MessageCostHook {
  beforeSend(tx: Tx, input: MessageReserveInput): Promise<MessageReserveResult>;
}

/**
 * A workspace sending on the fake sender gets the same starter credit as one on the fake voice
 * provider, where the deployment runs it; a Telnyx sender never does (the Telnyx voice rule).
 */
export function messageStarterCredit(
  env: Pick<Env, 'APP_ENV' | 'FAKE_WEBHOOK_SECRET' | 'KNOQRA_EDITION'>,
  provider: 'fake' | 'telnyx',
) {
  return grantsStarterCredit(env, provider === 'fake' ? { kind: 'fake' } : { kind: 'none' });
}

/**
 * Holds one of the edition's included texts when there is one (none in the core), else the
 * channel's flat rate on M2's ledger, keyed by the message id.
 */
export function ledgerMessageCost(env: Env): MessageCostHook {
  const included = includedUsageOf(env);
  return {
    async beforeSend(tx, input) {
      await ensureWallet(tx, input.orgId, {
        starterCredit: messageStarterCredit(env, input.provider),
      });
      const covered = await included.holdMessage(tx, {
        orgId: input.orgId,
        messageId: input.messageId,
        channel: input.channel,
        toE164: input.toE164,
      });
      if (covered) return { ok: true, decision: { outcome: 'ok', reason: 'ok' } };
      const reserved = await reserve(tx, {
        orgId: input.orgId,
        amountMicros: messagePriceMicros(env, {
          channel: input.channel,
          category: input.category ?? null,
          toE164: input.toE164,
        }),
        idempotencyKey: messageReserveKey(input.messageId),
        refType: 'message',
        refId: input.messageId,
        actorUserId: input.actorUserId,
      });
      if ('refused' in reserved) {
        const { reason } = reserved.refused;
        // `reserve` only refuses with a stop outcome: one of these two reasons.
        return { ok: false, reason: reason === 'stop_cap' ? 'stop_cap' : 'insufficient_funds' };
      }
      return { ok: true, decision: reserved.decision };
    },
  };
}

/** The message's hold on the ledger, if it was sent after message costs began. */
async function reservationOf(tx: Tx, orgId: string, messageId: string) {
  const [row] = await tx
    .select({ id: ledgerEntry.id, kind: ledgerEntry.kind, heldMicros: ledgerEntry.heldDeltaMicros })
    .from(ledgerEntry)
    .where(
      and(
        eq(ledgerEntry.organizationId, orgId),
        eq(ledgerEntry.idempotencyKey, messageReserveKey(messageId)),
      ),
    )
    .limit(1);
  return row?.kind === 'reserve' ? row : undefined;
}

export interface SettleMessageInput {
  orgId: string;
  messageId: string;
  channel: MessagingChannel;
  direction: 'inbound' | 'outbound';
  /** The message's status: the one it just moved to, or (for a final receipt) the one it holds. */
  status: string;
  /** A final `sent` receipt (Telnyx's `delivery_unconfirmed`): nothing further will arrive. */
  final?: boolean;
}

/**
 * Closes the message's hold when its status moves: delivered or read captures the rate, failed
 * releases it, and a final `sent` (ruling AS: Telnyx bills an unconfirmed message) captures it.
 * Every other status, an inbound message (free in Phase 1) and a message without a hold (sent
 * before message costs) change nothing. The ledger settles a hold at most once, so a
 * read after a capture, or a failure after one, returns the first settlement and posts nothing.
 * A message sent on an included text (an edition's) has no wallet hold: its included hold is
 * closed by the same rules instead.
 */
export async function settleMessageCost(
  tx: Tx,
  input: SettleMessageInput,
  included: IncludedUsage,
): Promise<void> {
  if (input.direction !== 'outbound') return;
  const capture =
    input.status === 'delivered' ||
    input.status === 'read' ||
    (input.status === 'sent' && input.final === true);
  if (!capture && input.status !== 'failed') return;
  await closeMessageHolds(
    tx,
    { orgId: input.orgId, messageId: input.messageId, capture: capture ? input.channel : null },
    included,
  );
}

export interface CloseMessageHoldsInput {
  orgId: string;
  messageId: string;
  /**
   * Captures when set (the message's channel), releases when null. A capture charges what the hold
   * reserved at send, whatever price that was, never a rate looked up again now: a price that
   * changes between the send and the receipt changes nothing already held.
   */
  capture: MessagingChannel | null;
}

/**
 * Closes whatever holds the message has: its included hold (an edition's) and its wallet hold.
 * Each close is keyed by the message, so closing again, by either path, posts nothing new. Used
 * by the status rules above and by the sweep of holds that never got a closing receipt
 * (messaging/hold-sweep.ts).
 */
export async function closeMessageHolds(
  tx: Tx,
  input: CloseMessageHoldsInput,
  included: IncludedUsage,
): Promise<void> {
  const capture = input.capture !== null;
  await included.settleMessage(tx, {
    orgId: input.orgId,
    messageId: input.messageId,
    capture,
  });
  const hold = await reservationOf(tx, input.orgId, input.messageId);
  if (!hold) return;
  const costMicros = input.capture === null ? 0 : hold.heldMicros;
  const entry = await settleReservation(tx, {
    orgId: input.orgId,
    reservationId: hold.id,
    costMicros,
    idempotencyKey: capture
      ? messageCaptureKey(input.messageId)
      : messageReleaseKey(input.messageId),
    refType: 'message',
    refId: input.messageId,
  });
  // nextStatus never moves a delivered or read message to failed (or back). The legal cases are a
  // failure after a capture by a final `sent` or by the sweep of a message the provider took: the
  // capture stands (Telnyx billed it), and the warning flags a provider that reported past what
  // was taken as final. Any other close of the other kind means a bug. Say so, with ids and kinds
  // only, as the call settle does.
  const expectedKind = capture ? 'capture' : 'release';
  if (entry.kind !== expectedKind || (capture && entry.balanceDeltaMicros !== -costMicros)) {
    logger.warn('ledger.settle_mismatch', {
      messageId: input.messageId,
      reservationId: hold.id,
      entryId: entry.id,
      expectedKind,
      actualKind: entry.kind,
    });
  }
}
