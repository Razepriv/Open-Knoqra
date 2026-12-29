import type { z } from '@hono/zod-openapi';
import {
  type ChannelDecision,
  currentPermissions,
  evaluateChannel,
  isEmergencyNumber,
  isSenderId,
  isTerminal,
  normalizePhone,
  type SpendDecision,
  VOICE_RATE_MICROS_PER_MINUTE,
} from '@knoqra/core';
import {
  type CallRow,
  call,
  callRoute,
  contact,
  type Database,
  type Tx,
  withTenant,
} from '@knoqra/db';
import { and, asc, eq, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import type { Env } from '../env';
import { insertCallAudit } from '../lib/call-audit';
import { callJsonById, toCallJson } from '../lib/call-json';
import { acquireCallLock, releaseCallLock } from '../lib/call-lock';
import { CONTACT_ID_PATTERN } from '../lib/contact-access';
import type { Tenant } from '../lib/context';
import { includedCallOf } from '../lib/included-usage';
import { type CallGuardJson, checkOutboundCall } from '../lib/outbound-call-guard';
import { latestPermissionEvents } from '../lib/permissions';
import { callBillingOf, quoteFor } from '../lib/pricing';
import {
  grantsStarterCredit,
  loadConnection,
  selectVoiceProvider,
  type VoiceProviderChoice,
} from '../lib/voice-provider';
import type { CreateBody, DialJson } from '../routes/calls-schemas';
import { holdFirstBlock } from './call-hold';
import { bindCallToDialItem } from './dial-items';
import { ensureWallet } from './ledger';
import { providerSpendDecision } from './provider-spend';

/**
 * Call authorization and answering: consent, the one-call lock, the spend reserve and the call
 * row. The HTTP layer (`routes/calls.ts`) maps the results and refusals to responses.
 */

const BLOCKED_MESSAGES: Partial<Record<ChannelDecision['reason'], string>> = {
  do_not_contact: 'Do not contact. Policy, not a task.',
  revoked: 'Call consent was revoked.',
  opted_out: 'This contact opted out of calls.',
};

const NEEDS_REVIEW_MESSAGE = 'Call consent is unknown. Confirm you may call this number.';

export type CallTarget =
  | {
      kind: 'ok';
      toE164: string;
      contact: { id: string; displayName: string } | null;
      decision: ChannelDecision;
    }
  | { kind: 'none' }
  | { kind: 'invalid_phone' }
  /** The contact is a short code or sender ID: it texts in but cannot be called. */
  | { kind: 'not_callable' }
  | { kind: 'emergency' }
  | { kind: 'contact_not_found' };

/**
 * Merges never form a cycle (a merge target must be unmerged), so a chain ends; past this many
 * hops the data is corrupt and the dial fails rather than read consent from a merged contact.
 */
const MAX_MERGE_HOPS = 32;

/** Looks for the holders again when one changed while the dial waited for its locks. */
const LOCK_ATTEMPTS = 3;

/** When several contacts govern one number, the strictest decision wins. */
const STRICTNESS: Record<ChannelDecision['reason'], number> = {
  granted: 0,
  unknown_manual_call: 1,
  // Never a manual-call decision; ranked with the refusals in case one ever is.
  consent_required: 2,
  ai_voice_requires_consent: 2,
  revoked: 3,
  opted_out: 4,
  do_not_contact: 5,
};

type ContactRow = {
  id: string;
  displayName: string;
  phoneE164: string;
  mergedIntoId: string | null;
};

const CONTACT_ROW = {
  id: contact.id,
  displayName: contact.displayName,
  phoneE164: contact.phoneE164,
  mergedIntoId: contact.mergedIntoId,
};

/** Contacts matching `where`, oldest first. Read without locks: `lockHolders` locks. */
function contactsWhere(tx: Tx, where: SQL | undefined): Promise<ContactRow[]> {
  return tx
    .select(CONTACT_ROW)
    .from(contact)
    .where(where)
    .orderBy(asc(contact.createdAt), asc(contact.id));
}

/** Follows a merged contact along merged_into_id to the live contact its history moved to. */
async function mergeTarget(tx: Tx, row: ContactRow): Promise<ContactRow> {
  let current = row;
  for (let hop = 0; current.mergedIntoId; hop++) {
    if (hop === MAX_MERGE_HOPS) throw new Error('contact merge chain too long');
    const [next] = await contactsWhere(tx, eq(contact.id, current.mergedIntoId));
    if (!next) throw new Error('merge target of contact not found');
    current = next;
  }
  return current;
}

/**
 * The contacts whose consent governs a call to a number: `live`, the unmerged contact holding it
 * (the phone index allows one), even when archived; and `targets`, the merge targets of every
 * merged contact holding it, oldest first. A merged contact keeps its number as history but its
 * consent moved to its target, so reading the merged row would turn a refusal into "unknown".
 */
type Holders = { live: ContactRow | undefined; targets: ContactRow[] };

async function holdersOf(tx: Tx, phoneE164: string): Promise<Holders> {
  const byPhone = eq(contact.phoneE164, phoneE164);
  const [live] = await contactsWhere(tx, and(byPhone, isNull(contact.mergedIntoId)));
  const targets = new Map<string, ContactRow>();
  for (const merged of await contactsWhere(tx, and(byPhone, isNotNull(contact.mergedIntoId)))) {
    const target = await mergeTarget(tx, merged);
    if (target.id !== live?.id) targets.set(target.id, target);
  }
  return { live, targets: [...targets.values()] };
}

/**
 * Takes FOR SHARE on every holder in one statement, in the byte order of id that merges and
 * dismisses lock in, so a dial and a merge cannot deadlock. Consent writers hold FOR UPDATE, so a
 * consent change commits either before this check or after the call. Returns the locked rows, or
 * null when one changed while the dial waited (merged, or the holder's number changed).
 */
async function lockHolders(tx: Tx, phoneE164: string, found: Holders): Promise<Holders | null> {
  const ids = [...(found.live ? [found.live.id] : []), ...found.targets.map((t) => t.id)];
  if (ids.length === 0) return found;
  const rows = await tx
    .select(CONTACT_ROW)
    .from(contact)
    .where(inArray(contact.id, ids))
    .orderBy(sql`${contact.id} collate "C"`)
    .for('share');
  const byId = new Map(rows.map((r) => [r.id, r]));
  const locked = ids.map((id) => byId.get(id)).filter((r) => r !== undefined);
  if (locked.length !== ids.length || locked.some((r) => r.mergedIntoId !== null)) return null;
  const live = found.live && byId.get(found.live.id);
  if (live && live.phoneE164 !== phoneE164) return null;
  return { live, targets: locked.filter((r) => r.id !== live?.id) };
}

/**
 * The decision for a number. An explicit call consent record on the contact holding it decides.
 * Without one (say an import or a new contact took a merged contact's number), the strictest of
 * "unknown" and the merge targets' decisions applies, so a merge followed by a re-import never
 * turns an opt-out or do not contact into a review click.
 */
async function decisionFor(tx: Tx, { live, targets }: Holders) {
  const statusOf = async (row: ContactRow) =>
    currentPermissions(await latestPermissionEvents(tx, row.id)).manual_call;
  const own = live ? await statusOf(live) : undefined;
  let chosen: { row: ContactRow; decision: ChannelDecision } | null = null;
  if (live) chosen = { row: live, decision: evaluateChannel('manual_call', own) };
  if (own === undefined) {
    for (const row of targets) {
      const decision = evaluateChannel('manual_call', await statusOf(row));
      if (!chosen || STRICTNESS[decision.reason] > STRICTNESS[chosen.decision.reason]) {
        chosen = { row, decision };
      }
    }
  }
  return {
    contact: chosen && { id: chosen.row.id, displayName: chosen.row.displayName },
    decision: chosen?.decision ?? evaluateChannel('manual_call', undefined),
  };
}

/**
 * The number to dial and the manual-call consent for it. A contact id wins over `to`; a contact
 * picked by id is a dial to its number, so a merged contact's number keeps the refusals the merge
 * moved to its target however it is dialed. `lock` takes the holders' locks (`lockHolders`).
 */
export async function resolveTarget(
  tx: Tx,
  input: { to?: string; contactId?: string },
  lock: boolean,
): Promise<CallTarget> {
  let typed: string | null = null;
  if (input.contactId !== undefined) {
    if (!CONTACT_ID_PATTERN.test(input.contactId)) return { kind: 'contact_not_found' };
  } else if (input.to !== undefined) {
    if (isEmergencyNumber(input.to)) return { kind: 'emergency' };
    const phone = normalizePhone(input.to);
    if (!phone.ok) return { kind: 'invalid_phone' };
    typed = phone.value;
  } else {
    return { kind: 'none' };
  }
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    let toE164 = typed;
    if (toE164 === null) {
      const [picked] = await contactsWhere(tx, eq(contact.id, input.contactId ?? ''));
      if (!picked) return { kind: 'contact_not_found' };
      if (isSenderId(picked.phoneE164)) return { kind: 'not_callable' };
      toE164 = picked.phoneE164;
    }
    const found = await holdersOf(tx, toE164);
    const holders = lock ? await lockHolders(tx, toE164, found) : found;
    if (holders) return { kind: 'ok', toE164, ...(await decisionFor(tx, holders)) };
  }
  throw new Error('the contacts holding the number kept changing');
}

type ConsentRefusal = { status: 422; code: 'call_blocked' } | { status: 409; code: 'needs_review' };

export function consentRefusal(
  decision: ChannelDecision,
  reviewConfirmed: boolean,
): (ConsentRefusal & { message: string }) | null {
  if (decision.outcome === 'blocked') {
    return {
      status: 422,
      code: 'call_blocked',
      message: BLOCKED_MESSAGES[decision.reason] ?? 'Consent does not allow this call.',
    };
  }
  if (decision.outcome === 'needs_review' && !reviewConfirmed) {
    return { status: 409, code: 'needs_review', message: NEEDS_REVIEW_MESSAGE };
  }
  return null;
}

export function dialOf(row: CallRow): DialJson {
  return {
    provider: row.provider === 'telnyx' || row.provider === 'plivo' ? row.provider : 'fake',
    to: row.toE164,
    from: row.fromE164,
    clientState: row.clientState,
  };
}

/** 32 random hex characters: the provider echoes it back on every webhook of the call. */
function newClientState(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const warningsOf = (decision: SpendDecision): SpendDecision[] =>
  decision.outcome === 'warn' ? [decision] : [];

/**
 * Claims the user's call slot for `callId`. When it is held by a call that has already ended (a
 * missed release), frees it with a compare-and-release on that holder and retries once; a holder
 * this tenant cannot see (another organization) counts as active.
 */
export async function claimCallLock(env: Env, db: Database, tenant: Tenant, callId: string) {
  const first = await acquireCallLock(env, tenant.userId, callId);
  if (first.ok) return true;
  const [held] = await withTenant(db, tenant.orgId, (tx) =>
    tx.select({ state: call.state }).from(call).where(eq(call.id, first.heldBy)).limit(1),
  );
  if (!held || !isTerminal(held.state)) return false;
  await releaseCallLock(env, tenant.userId, first.heldBy);
  return (await acquireCallLock(env, tenant.userId, callId)).ok;
}

/** A refusal raised inside the authorization transaction, so everything it wrote rolls back. */
export class CallRefused extends Error {
  constructor(
    readonly refusal:
      | {
          kind: 'consent';
          status: 422 | 409;
          code: 'call_blocked' | 'needs_review';
          message: string;
        }
      | { kind: 'target'; target: Exclude<CallTarget, { kind: 'ok' }> }
      | { kind: 'spend'; decision: SpendDecision }
      | { kind: 'rate' }
      | { kind: 'state'; alreadyMine: boolean }
      | { kind: 'guard'; guard: CallGuardJson }
      /** Not the item in progress in the caller's own dial list, or another contact's. */
      | { kind: 'dial_item' },
  ) {
    super('call refused');
    this.name = 'CallRefused';
  }
}

export function lockedCall(tx: Tx, id: string) {
  return tx.select().from(call).where(eq(call.id, id)).limit(1).for('update');
}

interface CreateInput {
  tenant: Tenant;
  env: Env;
  body: z.infer<typeof CreateBody>;
  choice: Exclude<VoiceProviderChoice, { kind: 'none' }>;
  fromE164: string;
  callId: string;
}

/** Step 5: re-check consent under the contact lock, reserve, insert the call and its route. */
export async function authorizeCall(tx: Tx, input: CreateInput) {
  const { tenant, env, body, choice, callId } = input;
  const reviewConfirmed = body.reviewConfirmed === true;
  const target = await resolveTarget(tx, body, true);
  if (target.kind !== 'ok') throw new CallRefused({ kind: 'target', target });
  const refusal = consentRefusal(target.decision, reviewConfirmed);
  if (refusal) throw new CallRefused({ kind: 'consent', ...refusal });
  // An edition's call guard (calling hours, call caps): refuses before anything is held.
  const attestation = body.attestation ?? null;
  const guarded = await checkOutboundCall(tx, env, {
    mode: 'authorize',
    tenant,
    toE164: target.toE164,
    contact: target.contact,
    consent: target.decision,
    attestation,
  });
  if (guarded.kind === 'refuse') throw new CallRefused({ kind: 'guard', guard: guarded.guard });
  // The price is fixed now, from the destination and the caller id, and kept on the call.
  const quote = quoteFor(env, target.toE164, input.fromE164);
  if (quote === null) throw new CallRefused({ kind: 'rate' });
  await ensureWallet(tx, tenant.orgId, { starterCredit: grantsStarterCredit(env, choice) });
  const reserved = await holdFirstBlock(tx, callBillingOf(env), {
    included: {
      orgId: tenant.orgId,
      callId,
      direction: 'outbound',
      rateCountry: quote.destination?.country ?? null,
      rateNumberType: quote.destination?.numberType ?? null,
      ownE164: input.fromE164,
      otherE164: target.toE164,
    },
    priceMicrosPerMinute: quote.priceMicrosPerMinute,
    actorUserId: tenant.userId,
  });
  if (reserved.kind === 'refused') {
    throw new CallRefused({ kind: 'spend', decision: reserved.decision });
  }
  const providerDecision = await providerSpendDecision(tx, new Date());
  if (providerDecision.outcome === 'stop') {
    // Throwing rolls the transaction back, so the reserve above is not kept.
    throw new CallRefused({ kind: 'spend', decision: providerDecision });
  }
  const [row] = await tx
    .insert(call)
    .values({
      id: callId,
      organizationId: tenant.orgId,
      userId: tenant.userId,
      contactId: target.contact?.id ?? null,
      direction: 'outbound',
      state: 'queued',
      fromE164: input.fromE164,
      toE164: target.toE164,
      provider: choice.kind,
      clientState: newClientState(),
      idempotencyKey: body.idempotencyKey,
      reservationId: reserved.reservationId,
      paidMinutes: reserved.paidMinutes,
      reviewConfirmed,
      priceMicrosPerMinute: quote.priceMicrosPerMinute,
      providerCostMicrosPerMinute: quote.costMicrosPerMinute,
      rateCountry: quote.destination?.country ?? null,
      rateNumberType: quote.destination?.numberType ?? null,
    })
    .returning();
  if (!row) throw new Error('call insert returned no row');
  if (body.dialItemId !== undefined) {
    const item = { id: body.dialItemId, contactId: body.contactId, userId: tenant.userId };
    if (!(await bindCallToDialItem(tx, item, callId))) throw new CallRefused({ kind: 'dial_item' });
  }
  await tx.insert(callRoute).values({
    clientState: row.clientState,
    organizationId: tenant.orgId,
    callId,
    provider: row.provider,
  });
  // The guard's evidence, with the call: a failure here rolls the call back.
  await guarded.record?.(tx, callId);
  // Never the numbers: they are PII.
  await insertCallAudit(tx, tenant, {
    action: 'call.create',
    outcome: 'allowed',
    entityId: callId,
    metadata: {
      reviewConfirmed,
      attestation,
      provider: row.provider,
      consent: target.decision.reason,
      spend: reserved.decision.reason,
      includedMinutes: reserved.includedMinutes,
      contactId: row.contactId,
    },
  });
  return {
    row,
    json: toCallJson({ row, contact: target.contact }),
    warnings: [...warningsOf(reserved.decision), ...warningsOf(providerDecision)],
  };
}

/** An inbound call ringing that nobody has answered yet: it holds no minutes. */
export function isAnswerable(row: CallRow): boolean {
  return (
    row.direction === 'inbound' &&
    row.state === 'ringing' &&
    row.reservationId === null &&
    row.paidMinutes === null
  );
}

/**
 * An inbound call this user already answered that has not connected yet: answering it again is a
 * retry (the Desk's or the app's phone could not pick it up yet), not a second answer.
 */
export function isAnsweredBy(row: CallRow, userId: string): boolean {
  return (
    row.direction === 'inbound' &&
    row.state === 'ringing' &&
    row.userId === userId &&
    (row.reservationId !== null || row.paidMinutes !== null)
  );
}

/**
 * Re-checks under the row lock, reserves and assigns the call to the answering user. A retry by
 * the user who answered it (isAnsweredBy) gets the call as it is, holding nothing more (`again`).
 */
export async function answerCall(tx: Tx, env: Env, tenant: Tenant, id: string) {
  const [row] = await lockedCall(tx, id);
  if (row && isAnsweredBy(row, tenant.userId)) {
    return { row, json: await callJsonById(tx, id), again: true };
  }
  if (!row || !isAnswerable(row)) {
    const alreadyMine =
      row?.userId === tenant.userId && (row.reservationId !== null || row.paidMinutes !== null);
    throw new CallRefused({ kind: 'state', alreadyMine });
  }
  // Only the fake provider grants credit: no edition needs to judge the connection here.
  const choice = selectVoiceProvider(env, await loadConnection(tx));
  await ensureWallet(tx, tenant.orgId, { starterCredit: grantsStarterCredit(env, choice) });
  // Inbound calls are priced at the flat voice rate.
  const reserved = await holdFirstBlock(tx, callBillingOf(env), {
    included: includedCallOf(row),
    priceMicrosPerMinute: VOICE_RATE_MICROS_PER_MINUTE,
    actorUserId: tenant.userId,
  });
  if (reserved.kind === 'refused') {
    throw new CallRefused({ kind: 'spend', decision: reserved.decision });
  }
  const providerDecision = await providerSpendDecision(tx, new Date());
  if (providerDecision.outcome === 'stop') {
    throw new CallRefused({ kind: 'spend', decision: providerDecision });
  }
  const [updated] = await tx
    .update(call)
    .set({
      userId: tenant.userId,
      reservationId: reserved.reservationId,
      paidMinutes: reserved.paidMinutes,
    })
    .where(eq(call.id, id))
    .returning();
  if (!updated) throw new Error('call update returned no row');
  await insertCallAudit(tx, tenant, {
    action: 'call.answer',
    outcome: 'allowed',
    entityId: id,
    metadata: { spend: reserved.decision.reason, includedMinutes: reserved.includedMinutes },
  });
  return { row: updated, json: await callJsonById(tx, id), again: false };
}
