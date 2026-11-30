import type { MessagingChannel } from '@knoqra/core';
import type { CallRow, Tx } from '@knoqra/db';
import type { Env } from '../env';

/**
 * Included usage: units an edition gives a workspace outside the wallet (for example a paid plan's
 * monthly call minutes and texts), drawn before the wallet is charged. The core has none, and with
 * none installed every call and message is held and charged on the wallet exactly as before.
 *
 * Every method runs inside the caller's tenant transaction. An edition takes its own lock before
 * the core takes the wallet's (never the other way round), and each method is idempotent: a replay
 * returns what the first call did. See docs/architecture.md, "Included usage".
 */
export interface IncludedUsage {
  /** Read-only, for the preflight: how many of `minutes` the call could take now (0 for none). */
  callMinutesAvailable(tx: Tx, call: IncludedCall, minutes: number): Promise<number>;
  /**
   * Holds up to `minutes` included minutes for the call, for the block that starts at
   * `fromPaidMinutes` (0 when the call is authorized or answered, then its paid minutes before
   * each mid-call extension). Returns the minutes held: 0 when none are included or none are left.
   * A replay for the same block returns the first answer.
   */
  holdCallMinutes(
    tx: Tx,
    call: IncludedCall,
    block: { minutes: number; fromPaidMinutes: number },
  ): Promise<number>;
  /**
   * When the call ends: covers its first `billedMinutes` from its holds, oldest first and never
   * more than they held, and closes every hold. Returns the minutes covered. Once per call: a
   * replay returns the same figure.
   */
  settleCallMinutes(
    tx: Tx,
    input: { orgId: string; callId: string; billedMinutes: number },
  ): Promise<number>;
  /** Holds one included message for an outbound message. True when held (then no wallet hold). */
  holdMessage(tx: Tx, message: IncludedMessage): Promise<boolean>;
  /**
   * Closes the message's included hold: `capture` uses it, otherwise it is released. True when
   * the message had one (then it has no wallet hold to settle).
   */
  settleMessage(
    tx: Tx,
    input: { orgId: string; messageId: string; capture: boolean },
  ): Promise<boolean>;
  /**
   * For the message hold sweep: the ids of messages whose included hold is still open and was
   * placed before `before`, oldest first, at most `limit`. Read-only.
   */
  staleMessageHolds(
    tx: Tx,
    input: { orgId: string; before: Date; limit: number },
  ): Promise<string[]>;
  /**
   * For the daily reconciliation: the estimated provider cost of the call minutes it covered for
   * calls settled in [from, to) that the wallet's captures do not already account for, so covered
   * minutes are never passed on to the wallet as drift.
   */
  coveredCallCostMicros(tx: Tx, input: { orgId: string; from: Date; to: Date }): Promise<number>;
}

/** What an edition needs to know about a call to decide whether it is included. */
export interface IncludedCall {
  orgId: string;
  callId: string;
  direction: 'inbound' | 'outbound';
  /** The rate table's country of an outbound call's destination, when it was priced by one. */
  rateCountry: string | null;
  rateNumberType: string | null;
  /** The workspace's own number on the call: the caller id outbound, the called number inbound. */
  ownE164: string | null;
  /** The other side's number. */
  otherE164: string;
}

export interface IncludedMessage {
  orgId: string;
  messageId: string;
  channel: MessagingChannel;
  /** The recipient's address. */
  toE164: string;
}

/** The core's included usage: none. */
export const NO_INCLUDED_USAGE: IncludedUsage = {
  callMinutesAvailable: async () => 0,
  holdCallMinutes: async () => 0,
  settleCallMinutes: async () => 0,
  holdMessage: async () => false,
  settleMessage: async () => false,
  staleMessageHolds: async () => [],
  coveredCallCostMicros: async () => 0,
};

/** The included usage in force: the first extension's, or none. */
export function includedUsageOf(env: Pick<Env, 'EXTENSIONS'>): IncludedUsage {
  for (const extension of env.EXTENSIONS ?? []) {
    if (extension.includedUsage) return extension.includedUsage;
  }
  return NO_INCLUDED_USAGE;
}

/** A call row as included usage sees it. */
export function includedCallOf(
  row: Pick<
    CallRow,
    'organizationId' | 'id' | 'direction' | 'rateCountry' | 'rateNumberType' | 'fromE164' | 'toE164'
  >,
): IncludedCall {
  const inbound = row.direction === 'inbound';
  return {
    orgId: row.organizationId,
    callId: row.id,
    direction: row.direction,
    rateCountry: row.rateCountry,
    rateNumberType: row.rateNumberType,
    ownE164: inbound ? row.toE164 : row.fromE164,
    otherE164: inbound ? row.fromE164 : row.toE164,
  };
}
