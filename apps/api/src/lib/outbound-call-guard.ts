import { z } from '@hono/zod-openapi';
import {
  CALL_ATTESTATIONS,
  CALL_GUARD_CODES,
  type CallAttestation,
  type ChannelDecision,
} from '@knoqra/core';
import type { Tx } from '@knoqra/db';
import type { Env } from '../env';
import type { Tenant } from './context';

/**
 * An edition's outbound call guard (`ApiExtension.outboundCallGuard`): what it sees, what it
 * answers, and the runner the call routes use. The core installs no guard.
 */

/** A guard's refusal: the 422 of `POST /calls` and the dialer's preflight both carry it. */
export const CallGuardSchema = z
  .object({
    code: z.enum(CALL_GUARD_CODES),
    /** Plain words for API users. The Desk and the app write their own from the fields below. */
    message: z.string(),
    /** The recipient's wall clock now, as `8:05 p.m.`, when the guard knows it. */
    recipientLocalTime: z.string().nullable(),
    /** The zone of that time, or null when the recipient's zone is not known. */
    recipientTimeZone: z.string().nullable(),
    windowStart: z.string().nullable(),
    windowEnd: z.string().nullable(),
    /** When the call may be placed, or null when nothing but a reason is missing. */
    retryAt: z.iso.datetime().nullable(),
    /** The reasons the caller may give to place the call; empty unless one is asked for. */
    attestations: z.array(z.enum(CALL_ATTESTATIONS)),
  })
  .openapi('CallGuard');
export type CallGuardJson = z.infer<typeof CallGuardSchema>;

export interface OutboundCallCheck {
  /**
   * `preflight`: the dialer asks what would happen; nothing is written. `authorize`: `POST /calls`,
   * inside the transaction that holds and inserts the call, after consent passed.
   */
  mode: 'preflight' | 'authorize';
  tenant: Tenant;
  toE164: string;
  contact: { id: string; displayName: string } | null;
  /** The `manual_call` decision for the call (never `blocked` here). */
  consent: ChannelDecision;
  /** The reason the caller gave for this call, if any. */
  attestation: CallAttestation | null;
}

/** Runs in the authorization transaction once the call row exists, to keep evidence with it. */
export type OutboundCallRecord = (tx: Tx, callId: string) => Promise<void>;

export type OutboundCallVerdict =
  | { kind: 'allow'; record?: OutboundCallRecord }
  | { kind: 'refuse'; guard: CallGuardJson };

export type OutboundCallGuard = (
  tx: Tx,
  env: Env,
  check: OutboundCallCheck,
) => Promise<OutboundCallVerdict>;

/**
 * Asks every installed guard, in order. The first refusal wins; the records of all the guards
 * that allowed run after the insert, in the same order. With no guard: allow, no database work.
 */
export async function checkOutboundCall(
  tx: Tx,
  env: Env,
  check: OutboundCallCheck,
): Promise<OutboundCallVerdict> {
  const records: OutboundCallRecord[] = [];
  for (const extension of env.EXTENSIONS ?? []) {
    if (!extension.outboundCallGuard) continue;
    const verdict = await extension.outboundCallGuard(tx, env, check);
    if (verdict.kind === 'refuse') return verdict;
    if (verdict.record) records.push(verdict.record);
  }
  if (records.length === 0) return { kind: 'allow' };
  return {
    kind: 'allow',
    record: async (recordTx, callId) => {
      for (const record of records) await record(recordTx, callId);
    },
  };
}
