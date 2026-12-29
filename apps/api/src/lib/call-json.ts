import { z } from '@hono/zod-openapi';
import {
  CALL_CUTOFF_REASONS,
  CALL_OUTCOMES,
  CALL_RESERVE_MINUTES,
  CALL_STATES,
  paidUntil,
} from '@knoqra/core';
import { type CallRow, call, contact, type Tx } from '@knoqra/db';
import { and, eq, type SQL } from 'drizzle-orm';

export const CALL_ID_PATTERN = /^cl_[0-9a-f]{32}$/;

export const CallContactSchema = z
  .object({ id: z.string(), displayName: z.string() })
  .openapi('CallContact');

export const CallSchema = z
  .object({
    id: z.string().openapi({ example: 'cl_0123456789abcdef0123456789abcdef' }),
    /** The workspace member the call belongs to (who dialed it, or who it rings). */
    userId: z.string(),
    direction: z.enum(['outbound', 'inbound']),
    state: z.enum(CALL_STATES).openapi({
      description:
        'The call state. The final states are completed, failed, busy, no_answer and canceled. ' +
        'An inbound call that ended with no answeredAt is a missed call, whichever final state it ' +
        'ended in (an unanswered inbound call usually ends canceled or no_answer, at the time the ' +
        'caller hung up): show it as Missed.',
    }),
    contact: CallContactSchema.nullable(),
    fromE164: z.string(),
    toE164: z.string(),
    createdAt: z.iso.datetime(),
    answeredAt: z.iso
      .datetime()
      .nullable()
      .openapi({
        description:
          'When the call was answered, or null when it never was. A final inbound call with no ' +
          'answer is a missed call.',
      }),
    endedAt: z.iso.datetime().nullable(),
    billableSeconds: z.number().int().nullable(),
    costMicros: z.number().int().nullable(),
    hangupCause: z.string().nullable(),
    outcome: z.enum(CALL_OUTCOMES).nullable(),
    outcomeNote: z.string().nullable(),
    reviewConfirmed: z.boolean(),
    /**
     * When the minutes held for the call run out (the answer plus its paid minutes). The server
     * tries to hold more shortly before. Null until the call is answered, or when it holds nothing.
     */
    paidUntil: z.iso.datetime().nullable(),
    /**
     * Set when the wallet or the monthly spend cap could not pay for more minutes. On a live call,
     * the call will be ended at `at` unless credit is added first; on an ended call whose
     * `hangupCause` is `cut_off`, KNOQRA ended it then.
     */
    cutOff: z
      .object({ reason: z.enum(CALL_CUTOFF_REASONS), at: z.iso.datetime() })
      .nullable()
      .openapi('CallCutOff'),
  })
  .openapi('Call');
export type CallJson = z.infer<typeof CallSchema>;

/** A call row with its contact (null when there is none, or it was deleted). */
export interface CallWithContact {
  row: CallRow;
  contact: { id: string; displayName: string } | null;
}

const iso = (value: Date | null): string | null => value?.toISOString() ?? null;

/**
 * The billed minutes a call's holds cover: the stored count, or the first block for a call that
 * holds something but was authorized before mid-call metering (no stored count). Null without a hold.
 */
export function paidMinutesOf(row: Pick<CallRow, 'paidMinutes' | 'reservationId'>): number | null {
  if (row.paidMinutes !== null) return row.paidMinutes;
  return row.reservationId === null ? null : CALL_RESERVE_MINUTES;
}

/**
 * The paid minutes a call is metered and billed by: what its holds cover, or 0 for a call that
 * holds nothing and carries a cut-off (an inbound call answered at the provider whose first block
 * the wallet refused). Null for a call that holds nothing and was never cut off.
 */
export function meteredMinutesOf(
  row: Pick<CallRow, 'paidMinutes' | 'reservationId' | 'cutoffAt'>,
): number | null {
  return paidMinutesOf(row) ?? (row.cutoffAt === null ? null : 0);
}

function paidUntilOf(row: CallRow): string | null {
  const paid = paidMinutesOf(row);
  if (row.answeredAt === null || paid === null) return null;
  return paidUntil(row.answeredAt, paid).toISOString();
}

export function toCallJson({ row, contact: who }: CallWithContact): CallJson {
  return {
    id: row.id,
    userId: row.userId,
    direction: row.direction,
    state: row.state,
    contact: who,
    fromE164: row.fromE164,
    toE164: row.toE164,
    createdAt: row.createdAt.toISOString(),
    answeredAt: iso(row.answeredAt),
    endedAt: iso(row.endedAt),
    billableSeconds: row.billableSeconds,
    costMicros: row.costMicros,
    hangupCause: row.hangupCause,
    outcome: row.outcome,
    outcomeNote: row.outcomeNote,
    reviewConfirmed: row.reviewConfirmed,
    paidUntil: paidUntilOf(row),
    cutOff:
      row.cutoffReason !== null && row.cutoffAt !== null
        ? { reason: row.cutoffReason, at: row.cutoffAt.toISOString() }
        : null,
  };
}

/** Calls joined to their contact on the tenant-composite key (RLS-scoped `tx`). */
export function selectCalls(tx: Tx) {
  return tx
    .select({
      row: call,
      contactId: contact.id,
      contactName: contact.displayName,
    })
    .from(call)
    .leftJoin(
      contact,
      and(eq(contact.organizationId, call.organizationId), eq(contact.id, call.contactId)),
    );
}

type JoinedRow = { row: CallRow; contactId: string | null; contactName: string | null };

export function fromJoined(joined: JoinedRow): CallWithContact {
  return {
    row: joined.row,
    contact:
      joined.contactId !== null && joined.contactName !== null
        ? { id: joined.contactId, displayName: joined.contactName }
        : null,
  };
}

/** One call with its contact, or undefined. */
export async function findCallWithContact(
  tx: Tx,
  where: SQL | undefined,
): Promise<CallWithContact | undefined> {
  const [joined] = await selectCalls(tx).where(where).limit(1);
  return joined ? fromJoined(joined) : undefined;
}

/** The call as JSON after a write, read back with its contact. */
export async function callJsonById(tx: Tx, id: string): Promise<CallJson> {
  const found = await findCallWithContact(tx, eq(call.id, id));
  if (!found) throw new Error('call vanished inside its own transaction');
  return toCallJson(found);
}
