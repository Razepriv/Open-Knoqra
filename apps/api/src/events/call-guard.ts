import { EMERGENCY_CALL_MESSAGE, emergencyCode, normalizePhone } from '@knoqra/core';
import {
  auditEvent,
  call,
  callRoute,
  type Database,
  notification,
  type ProviderCredentialRow,
  providerEventRaw,
  providerNumberRoute,
  type Tx,
  withTenant,
} from '@knoqra/db';
import { ProviderApiError, type TelnyxOutboundStart, telnyxOutboundStart } from '@knoqra/providers';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { buildProvider, openConnectionSecret } from '../connectors/registry';
import type { Env } from '../env';
import { logger } from '../lib/logger';
import { workspaceOwnerIds } from '../lib/owners';
import { ringLegOf } from '../lib/ring-leg';
import { isValidMasterKey } from '../lib/secret-envelope';
import { loadConnection } from '../lib/voice-provider';
import { reportError } from '../observability/report';
import { attributedTo } from './raw-event';

/**
 * The server-side backstop for calls the browser places itself. The Desk dials through the Telnyx
 * WebRTC SDK with the workspace's own credential, after `POST /calls` has authorized the call and
 * issued its client state. Anyone holding that login token can skip the API and dial anything,
 * 911 included: Telnyx always connects emergency calls (and charges for those without a
 * registered address), and a call made outside the API is never billed.
 *
 * So when Telnyx reports an outgoing call starting (`call.initiated`), this guard hangs it up at
 * once if it dials an emergency or special short code, or if it is not the one call that a call
 * the API created authorizes, by the client state it carries: same destination, same caller id,
 * authorization still waiting for its dial. The first call that matches is bound to the authorization here, so its later events
 * are billed and metered and no second call can use it. Inbound calls are never touched: the guard
 * reads only events Telnyx itself marks `outgoing`. The hang-up uses the workspace's own Telnyx
 * key, and the block is recorded once (an audit row and an in-app notification to each owner),
 * with no call row and no charge. A call the guard cannot trace to any workspace is hung up through
 * the editions' `untracedCallHangUp` (the platform account, in KNOQRA Cloud) and only logged. On a
 * connection an edition shares between workspaces, only the client state traces a call. A leg an
 * edition placed itself to ring a workspace's login for an inbound call is let through (isRingLeg).
 */

const TELNYX = 'telnyx';

/**
 * How long an authorization waits for its dial: the stale-call sweep ends a call that has not
 * connected after this long anyway (events/stale-calls.ts).
 */
const AUTHORIZATION_SECONDS = 10 * 60;

/** An outbound call the API authorized that no Telnyx call has started yet. */
const PENDING_STATES = ['queued', 'initiating'] as const;

/** Telnyx's error code for a hang-up of a call that has already ended. */
const CALL_ALREADY_ENDED = '90018';

export type BlockReason = 'emergency' | 'unauthorized';

export interface GuardContext {
  env: Env;
  db: Database;
  rawEventId: string;
  /** The workspace whose own key verified the delivery (a per-connection URL), else null. */
  connectorOrgId: string | null;
  /** For tests: no network in tests. */
  fetch?: typeof fetch;
}

/**
 * `pass`: not the guard's to stop; handle the event as usual. `blocked`: hung up (or already
 * ended) and recorded; the raw event is final. `refused`: Telnyx permanently refused the hang-up;
 * logged and reported, and the raw event is marked ignored so it is not retried.
 */
export type GuardOutcome =
  | { kind: 'pass' }
  | { kind: 'blocked'; reason: BlockReason }
  | { kind: 'refused'; reason: string };

const PASS: GuardOutcome = { kind: 'pass' };

/**
 * The queue path: runs on every stored provider event before it is normalized. Throws when the
 * hang-up failed in a way worth retrying (network, 5xx, 408, 429), so the queue retries it.
 */
export async function guardOutboundCall(
  ctx: GuardContext,
  provider: string,
  body: unknown,
): Promise<GuardOutcome> {
  if (provider !== TELNYX) return PASS;
  const start = telnyxOutboundStart(body);
  if (start === null) return PASS;
  const code = emergencyCode(start.to);
  if (code === null && isRingLeg(ctx, provider, body)) return PASS;
  if (code === null && start.clientState !== null) {
    const claim = await claimByClientState(ctx, start);
    if (claim.kind === 'authorized') return PASS;
    if (claim.kind === 'canceled') return endCanceled(ctx, start, claim.orgId);
  }
  if (code === null && start.clientState === null && (await boundCall(ctx.db, start))) return PASS;
  return block(ctx, start, code);
}

/**
 * A leg an edition placed itself, on a shared URL, to ring a workspace's login for an inbound call
 * (ApiExtension.ringLeg): no one dialed it, and the call it rings for is billed and recorded as an
 * inbound call (events/ring-leg.ts). Only the edition can place one (in KNOQRA Cloud, on a Voice
 * API application only KNOQRA's key reaches), so it is let through; it still never reaches an
 * emergency number (checked first).
 */
function isRingLeg(ctx: GuardContext, provider: string, body: unknown): boolean {
  if (ctx.connectorOrgId !== null) return false;
  return ringLegOf(ctx.env, provider, body, ctx.fetch ? { fetch: ctx.fetch } : {}) !== null;
}

/**
 * The webhook fast path, for emergency calls only: run right after the event is stored and queued,
 * so a 911 call is cut without waiting for the queue's batch window. Never throws; whatever it
 * cannot do, the queue path does.
 */
export async function hangUpEmergencyNow(ctx: GuardContext, body: unknown): Promise<void> {
  try {
    const start = telnyxOutboundStart(body);
    if (start === null) return;
    const code = emergencyCode(start.to);
    if (code === null) return;
    const outcome = await block(ctx, start, code);
    logger.info('call_guard.fast_path', { rawEventId: ctx.rawEventId, outcome: outcome.kind });
  } catch (error) {
    logger.warn('call_guard.fast_path_failed', { rawEventId: ctx.rawEventId, error });
  }
}

async function block(
  ctx: GuardContext,
  start: TelnyxOutboundStart,
  code: string | null,
): Promise<GuardOutcome> {
  const why: BlockReason = code === null ? 'unauthorized' : 'emergency';
  const target = await resolveWorkspace(ctx, start);
  if (target === null) return blockUntraced(ctx, start, why);
  if (target.shared) return blockUntraced(ctx, start, why, target.connection);
  const hangup = await hangUpTraced(ctx, target.connection, start);
  if (hangup.kind === 'refused') {
    logger.error('call_guard.hangup_refused', {
      rawEventId: ctx.rawEventId,
      orgId: target.orgId,
      reason: why,
      status: hangup.status,
      code: hangup.code,
    });
    reportError(new Error(`call_guard.hangup_refused ${hangup.status}`), { where: 'call_guard' });
    return { kind: 'refused', reason: `hangup_refused_${hangup.status}` };
  }
  const recorded = await recordBlocked(ctx, target.orgId, start, why, code, hangup.kind);
  logger.warn('call_guard.blocked', {
    rawEventId: ctx.rawEventId,
    orgId: target.orgId,
    reason: why,
    hangup: hangup.kind,
    recorded,
  });
  return { kind: 'blocked', reason: why };
}

/**
 * The workspace's own authorization, canceled in the app (the dial failed, or the person hung up
 * before Telnyx reported the call), whose call Telnyx still started: it is ended, quietly. It is
 * no call from outside KNOQRA, so it is not recorded as blocked and no owner is alarmed.
 */
async function endCanceled(
  ctx: GuardContext,
  start: TelnyxOutboundStart,
  orgId: string,
): Promise<GuardOutcome> {
  const connection = await withTenant(ctx.db, orgId, (tx) => loadConnection(tx));
  if (!onWorkspaceConnection(connection, start)) return block(ctx, start, null);
  const hangup = await hangUpTraced(ctx, connection, start);
  if (hangup.kind === 'refused') {
    logger.error('call_guard.hangup_refused', {
      rawEventId: ctx.rawEventId,
      orgId,
      reason: 'canceled',
      status: hangup.status,
      code: hangup.code,
    });
    reportError(new Error(`call_guard.hangup_refused ${hangup.status}`), { where: 'call_guard' });
    return { kind: 'refused', reason: `hangup_refused_${hangup.status}` };
  }
  await markBlockedEvent(ctx.db, ctx.rawEventId, orgId);
  logger.info('call_guard.canceled_call_ended', {
    rawEventId: ctx.rawEventId,
    orgId,
    hangup: hangup.kind,
  });
  return { kind: 'blocked', reason: 'unauthorized' };
}

/**
 * Hangs up a call traced to a workspace with that workspace's key. On a shared URL, when Telnyx
 * refuses that key for this call (a workspace on its own account that names the platform's
 * connection, or a key rotated since it was sealed), the edition's untraced hang-up tries next:
 * in KNOQRA Cloud, the platform key, for a call on the platform's connection. A traced call that
 * nothing can end is the one that would run unbilled.
 */
async function hangUpTraced(
  ctx: GuardContext,
  connection: ProviderCredentialRow,
  start: TelnyxOutboundStart,
): Promise<Hangup> {
  const first = await hangUp(ctx, connection, start.callControlId);
  if (first.kind !== 'refused' || ctx.connectorOrgId !== null) return first;
  const endCall = untracedHangUp(ctx, start);
  if (endCall === null) return first;
  const second = await endWith(endCall, start.callControlId);
  logger.warn('call_guard.hangup_fallback', {
    rawEventId: ctx.rawEventId,
    status: first.status,
    code: first.code,
    fallback: second.kind,
  });
  return second.kind === 'refused' ? first : second;
}

/**
 * A call the guard must stop but cannot trace to a workspace: an event on a shared webhook URL
 * whose caller id is no workspace's number, or a call on a shared connection (see
 * resolveWorkspace). It is hung up through the editions' `untracedCallHangUp` (in KNOQRA Cloud,
 * with the platform account's key when it is on the platform's connection) and logged, never
 * recorded in a workspace. A call on a shared connection that no edition can end now (its account
 * switched off, or moved to another connection) is ended with the key of the workspace whose
 * number it shows, `shownConnection`, still recorded in no workspace. Only when nothing can end it
 * (no edition controls its connection, or it came on a per-connection URL whose workspace's
 * connection it is not on) is it just logged; the call handler then parks it as unknown_call.
 */
async function blockUntraced(
  ctx: GuardContext,
  start: TelnyxOutboundStart,
  why: BlockReason,
  shownConnection: ProviderCredentialRow | null = null,
): Promise<GuardOutcome> {
  let endCall = ctx.connectorOrgId === null ? untracedHangUp(ctx, start) : null;
  if (endCall === null && shownConnection !== null) {
    endCall = await workspaceEndCall(ctx, shownConnection);
  }
  if (endCall === null) {
    logger.error('call_guard.no_workspace', { rawEventId: ctx.rawEventId, reason: why });
    reportError(new Error('call_guard.no_workspace'), { where: 'call_guard' });
    return PASS;
  }
  const hangup = await endWith(endCall, start.callControlId);
  if (hangup.kind === 'refused') {
    logger.error('call_guard.hangup_refused', {
      rawEventId: ctx.rawEventId,
      orgId: null,
      reason: why,
      status: hangup.status,
      code: hangup.code,
    });
    reportError(new Error(`call_guard.hangup_refused ${hangup.status}`), { where: 'call_guard' });
    return { kind: 'refused', reason: `hangup_refused_${hangup.status}` };
  }
  const recorded = await markBlockedEvent(ctx.db, ctx.rawEventId);
  logger.warn('call_guard.blocked', {
    rawEventId: ctx.rawEventId,
    orgId: null,
    reason: why,
    hangup: hangup.kind,
    recorded,
  });
  // Once per event (the webhook fast path and the queue may both get here): someone dialed on
  // KNOQRA's connection outside any workspace.
  if (recorded) reportError(new Error('call_guard.untraced_call_blocked'), { where: 'call_guard' });
  return { kind: 'blocked', reason: why };
}

/** The first edition's way to end an untraced call on its connection, or null. */
function untracedHangUp(
  ctx: GuardContext,
  start: TelnyxOutboundStart,
): ((callControlId: string) => Promise<void>) | null {
  for (const extension of ctx.env.EXTENSIONS ?? []) {
    const endCall = extension.untracedCallHangUp?.(
      ctx.env,
      { connectionId: start.connectionId },
      ctx.fetch ? { fetch: ctx.fetch } : {},
    );
    if (endCall) return endCall;
  }
  return null;
}

/**
 * Marks the raw event of a blocked call processed, outside any workspace (the table has no
 * row-level security), and gives it to the call's workspace when one is known. Only the first of
 * the webhook fast path and the queue gets true.
 */
async function markBlockedEvent(
  db: Database,
  rawEventId: string,
  orgId: string | null = null,
): Promise<boolean> {
  const claimed = await db
    .update(providerEventRaw)
    .set({
      status: 'processed',
      processedAt: new Date(),
      parkReason: null,
      ...(orgId === null ? {} : { organizationId: attributedTo(orgId) }),
    })
    .where(
      and(
        eq(providerEventRaw.id, rawEventId),
        inArray(providerEventRaw.status, ['pending', 'parked']),
      ),
    )
    .returning({ id: providerEventRaw.id });
  return claimed.length > 0;
}

/** A SIP, SIPS or tel URI anywhere in the text (a display name may come first). */
const URI = /(sips?|tel):([^@;>?\s]*)(?:@([^;:>?\s]*))?/i;

/** Only the characters a written phone number has, with at least one digit. */
const PHONE_TEXT = /^(?=.*\d)[+\d\s().-]+$/;

interface Address {
  /** The user part of a URI, or the whole text up to any `;` or `@`, percent-decoded. */
  user: string;
  /** A SIP URI's host, lower case; null for a tel URI or plain text. */
  host: string | null;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text).trim();
  } catch {
    return text.trim();
  }
}

function addressOf(value: string): Address {
  const text = value.trim();
  const uri = URI.exec(text);
  if (uri) {
    const scheme = (uri[1] ?? '').toLowerCase();
    const host = uri[3] ? uri[3].toLowerCase() : null;
    return { user: decoded(uri[2] ?? ''), host: scheme === 'tel' ? null : host };
  }
  return { user: decoded(text.split(/[;@]/)[0] ?? ''), host: null };
}

/**
 * The E.164 number written in `user`, read as Telnyx and the API read numbers: with its country
 * code, or a North American number without one. Null when it is not one.
 */
function numberIn(user: string): string | null {
  if (!PHONE_TEXT.test(user)) return null;
  const phone = normalizePhone(user);
  return phone.ok ? phone.value : null;
}

/** Telnyx's own SIP hosts: a number dialed through the SDK may be reported as a URI on one. */
const isTelnyxHost = (host: string) => host === 'telnyx.com' || host.endsWith('.telnyx.com');

/**
 * Whether Telnyx's reported destination is exactly the number the API authorized (E.164): written
 * with or without its `+`, as a North American number without its country code, or as a SIP URI
 * on a Telnyx host. A longer number that merely ends with it, or a SIP address elsewhere, is not.
 */
export function sameDestination(authorizedE164: string, reported: string): boolean {
  const { user, host } = addressOf(reported);
  if (host !== null && !isTelnyxHost(host)) return false;
  if (!PHONE_TEXT.test(user)) return false;
  const digits = user.replace(/\D/g, '');
  if (digits === '') return false;
  if (user.startsWith('+')) return numberIn(user) === authorizedE164;
  // Digits only: the full number without its `+`, or a North American number without its `1`.
  return `+${digits}` === authorizedE164 || numberIn(digits) === authorizedE164;
}

/**
 * What a call's caller id (Telnyx's `from`) presents: a phone number, an unreadable one (phone
 * characters that make no valid number), or none (absent, or a SIP user name, which is not a
 * number any callee sees).
 */
export type PresentedCallerId =
  | { kind: 'number'; e164: string }
  | { kind: 'unreadable' }
  | { kind: 'none' };

export function presentedCallerId(from: string | null): PresentedCallerId {
  if (from === null) return { kind: 'none' };
  const { user } = addressOf(from);
  if (!PHONE_TEXT.test(user)) return { kind: 'none' };
  const e164 = numberIn(user) ?? numberWithoutPlus(user);
  return e164 === null ? { kind: 'unreadable' } : { kind: 'number', e164 };
}

/**
 * A full international number written as digits only, without its `+` (as Telnyx may report a
 * caller id): `447700900123` is +447700900123, which the North American reading refuses.
 */
function numberWithoutPlus(user: string): string | null {
  if (!/^\d+$/.test(user)) return null;
  return numberIn(`+${user}`);
}

/**
 * Whether the call shows the caller id the API authorized it with: the workspace's own number. A
 * login on a shared connection can set any caller id, so any other number, or a number-like id
 * that reads as none, is refused. A caller id that is no number at all (a SIP user name) shows no
 * workspace's number and is let through; it is logged, so a live account shows what Telnyx sends.
 */
function showsAuthorizedCallerId(
  ctx: GuardContext,
  start: TelnyxOutboundStart,
  authorizedFrom: string,
): boolean {
  // The authorized number itself, however Telnyx writes it (with or without `+`, a North American
  // number without its `1`, a URI on a Telnyx host): no number database decides this one.
  if (start.from === null) {
    // No caller id at all: the Desk and the app always show the workspace's number, so the API
    // authorized no such call. It is refused like any other caller id the API did not authorize.
    logger.warn('call_guard.no_caller_id', { rawEventId: ctx.rawEventId });
    return false;
  }
  if (sameDestination(authorizedFrom, start.from)) return true;
  const presented = presentedCallerId(start.from);
  if (presented.kind === 'none') {
    logger.info('call_guard.caller_id_not_a_number', {
      rawEventId: ctx.rawEventId,
      present: start.from !== null,
    });
    return true;
  }
  return presented.kind === 'number' && presented.e164 === authorizedFrom;
}

/** Whether the authorization was created at most AUTHORIZATION_SECONDS before Telnyx started the call. */
function authorizationFresh(createdAt: Date, start: TelnyxOutboundStart): boolean {
  const startedAt = Date.parse(start.occurredAt);
  const at = Number.isNaN(startedAt) ? Date.now() : startedAt;
  return createdAt.getTime() >= at - AUTHORIZATION_SECONDS * 1000;
}

/**
 * Binds the Telnyx call to the authorization (its route, then its call row): the one call an
 * authorization admits. False when another call took it first. Inside the authorization's tenant
 * transaction, with its call row locked.
 */
async function bindAuthorization(
  tx: Tx,
  callId: string,
  clientState: string,
  callControlId: string,
): Promise<boolean> {
  const [taken] = await tx
    .select({ clientState: callRoute.clientState })
    .from(callRoute)
    .where(and(eq(callRoute.provider, TELNYX), eq(callRoute.providerCallId, callControlId)))
    .limit(1);
  // This Telnyx call already belongs to another authorization.
  if (taken && taken.clientState !== clientState) return false;
  const bound = await tx
    .update(callRoute)
    .set({ providerCallId: callControlId })
    .where(and(eq(callRoute.clientState, clientState), isNull(callRoute.providerCallId)))
    .returning({ clientState: callRoute.clientState });
  if (bound.length === 0) return false;
  await tx.update(call).set({ providerCallId: callControlId }).where(eq(call.id, callId));
  return true;
}

/**
 * Whether the call carries the client state of an outbound Telnyx call the API created that
 * authorizes it, and if so binds it, so a second call with the same client state is refused. It
 * authorizes it when it is to the same destination (exact E.164), shows the same caller id, comes
 * from the same connection, and is either already this very call or still waiting for its dial
 * (not ended, not canceled, at most AUTHORIZATION_SECONDS old). A per-connection URL may only use
 * its own workspace's client states. A state lifted from an inbound call does not authorize a dial.
 */
type Claim = { kind: 'authorized' } | { kind: 'refused' } | { kind: 'canceled'; orgId: string };

const AUTHORIZED: Claim = { kind: 'authorized' };
const REFUSED: Claim = { kind: 'refused' };

async function claimByClientState(ctx: GuardContext, start: TelnyxOutboundStart): Promise<Claim> {
  const clientState = start.clientState;
  if (clientState === null) return REFUSED;
  const [route] = await ctx.db
    .select({
      orgId: callRoute.organizationId,
      callId: callRoute.callId,
      provider: callRoute.provider,
    })
    .from(callRoute)
    .where(eq(callRoute.clientState, clientState))
    .limit(1);
  if (!route || route.provider !== TELNYX) return REFUSED;
  if (ctx.connectorOrgId !== null && route.orgId !== ctx.connectorOrgId) return REFUSED;
  return withTenant(ctx.db, route.orgId, async (tx): Promise<Claim> => {
    const [row] = await tx
      .select()
      .from(call)
      .where(eq(call.id, route.callId))
      .limit(1)
      .for('update');
    if (row?.direction !== 'outbound' || row.provider !== TELNYX) return REFUSED;
    if (!sameDestination(row.toE164, start.to)) return REFUSED;
    if (!showsAuthorizedCallerId(ctx, start, row.fromE164)) return REFUSED;
    if (!onWorkspaceConnection(await loadConnection(tx), start)) return REFUSED;
    const ownCall = row.providerCallId === null || row.providerCallId === start.callControlId;
    // Canceled in the app, but Telnyx started it (or a later event of it bound it first): this
    // workspace's own call, and still not to run.
    if (row.state === 'canceled' && ownCall) return { kind: 'canceled', orgId: route.orgId };
    // Already bound: only this very call (a later event of it may have bound it first).
    if (row.providerCallId !== null) return ownCall ? AUTHORIZED : REFUSED;
    if (!(PENDING_STATES as readonly string[]).includes(row.state)) return REFUSED;
    if (!authorizationFresh(row.createdAt, start)) return REFUSED;
    return (await bindAuthorization(tx, row.id, clientState, start.callControlId))
      ? AUTHORIZED
      : REFUSED;
  });
}

/**
 * An earlier event of this very call (with its client state) already bound it to a call, which
 * the app has not canceled. A call that reaches Telnyx without its client state is otherwise never
 * the API's: every call the Desk and the app place carries it.
 */
async function boundCall(db: Database, start: TelnyxOutboundStart): Promise<boolean> {
  const [route] = await db
    .select({ callId: callRoute.callId, orgId: callRoute.organizationId })
    .from(callRoute)
    .where(and(eq(callRoute.provider, TELNYX), eq(callRoute.providerCallId, start.callControlId)))
    .limit(1);
  if (route === undefined) return false;
  const [row] = await withTenant(db, route.orgId, (tx) =>
    tx.select({ state: call.state }).from(call).where(eq(call.id, route.callId)).limit(1),
  );
  return row !== undefined && row.state !== 'canceled';
}

/**
 * The workspace is connected to Telnyx and, when both sides name a connection, the call is on that
 * connection: a login on another connection (another account) is not the workspace's. The stored
 * connection id is one Telnyx showed the workspace's own key when it was saved
 * (connectors/ownership.ts), so a workspace cannot claim calls on a connection it merely typed,
 * such as the shared one of an account that other workspaces' browser logins use.
 */
function onWorkspaceConnection(
  connection: ProviderCredentialRow | null,
  start: TelnyxOutboundStart,
): connection is ProviderCredentialRow {
  if (connection === null || connection.provider !== TELNYX) return false;
  return (
    start.connectionId === null ||
    connection.connectionId === null ||
    connection.connectionId === start.connectionId
  );
}

interface Workspace {
  orgId: string;
  connection: ProviderCredentialRow;
  /** On a connection an edition shares between workspaces: the caller id traces nothing there. */
  shared: boolean;
}

/**
 * The workspace whose Telnyx account placed the call: the one whose key verified the delivery
 * (per-connection URL), else the owner of the `from` number. Its connection must be Telnyx and,
 * when Telnyx reports the connection id, the same connection: a spoofed caller id never makes the
 * guard act for, or notify, another workspace. On a connection an edition shares between
 * workspaces (onSharedConnection) every workspace stores the same connection id, so the `from`
 * number traces nothing there: such a call is `shared`, and handled as untraced.
 */
async function resolveWorkspace(
  ctx: GuardContext,
  start: TelnyxOutboundStart,
): Promise<Workspace | null> {
  const orgId = ctx.connectorOrgId ?? (await orgOfNumber(ctx.db, start.from));
  if (orgId === null) return null;
  return withTenant(ctx.db, orgId, async (tx) => {
    const connection = await loadConnection(tx);
    if (!onWorkspaceConnection(connection, start)) return null;
    const shared = ctx.connectorOrgId === null && (await onSharedConnection(tx, ctx.env, start));
    return { orgId, connection, shared };
  });
}

/**
 * Whether an edition shares the call's connection between workspaces (ApiExtension.sharedConnection,
 * the platform account's connection in KNOQRA Cloud), asked inside the tenant transaction of the
 * workspace whose number the call shows: any workspace's browser login on it can show any
 * workspace's number.
 */
async function onSharedConnection(tx: Tx, env: Env, start: TelnyxOutboundStart): Promise<boolean> {
  for (const extension of env.EXTENSIONS ?? []) {
    if (await extension.sharedConnection?.(tx, env, start.connectionId)) return true;
  }
  return false;
}

async function orgOfNumber(db: Database, from: string | null): Promise<string | null> {
  const presented = presentedCallerId(from);
  if (presented.kind !== 'number') return null;
  const [route] = await db
    .select({ orgId: providerNumberRoute.organizationId })
    .from(providerNumberRoute)
    .where(
      and(eq(providerNumberRoute.provider, TELNYX), eq(providerNumberRoute.e164, presented.e164)),
    )
    .limit(1);
  return route?.orgId ?? null;
}

export type Hangup =
  | { kind: 'hung_up' }
  | { kind: 'already_ended' }
  | { kind: 'refused'; status: number; code: string };

/** Hangs the call up with the workspace's own Telnyx key (see endWith). */
async function hangUp(
  ctx: GuardContext,
  connection: ProviderCredentialRow,
  callControlId: string,
): Promise<Hangup> {
  return endWith(await workspaceEndCall(ctx, connection), callControlId);
}

/** Ends calls with the workspace's own Telnyx key. Throws when the key cannot be opened. */
async function workspaceEndCall(
  ctx: GuardContext,
  connection: ProviderCredentialRow,
): Promise<(callControlId: string) => Promise<void>> {
  const masterKey = ctx.env.CREDENTIALS_MASTER_KEY;
  if (!isValidMasterKey(masterKey)) throw new Error('call_guard.no_master_key');
  const secret = await openConnectionSecret(connection, masterKey);
  const built = buildProvider(connection, secret, {
    env: ctx.env,
    ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
  });
  if (built.kind !== 'telnyx') throw new Error('call_guard.not_telnyx');
  return (id) => built.provider.endCall(id);
}

/**
 * Ends the call. A call that already ended counts as done. A 4xx other than 408 and 429 will not
 * succeed on retry, so it is returned as refused; anything else (network, 5xx, 408, 429, an
 * unopenable key) throws so the queue retries.
 */
export async function endWith(
  endCall: (callControlId: string) => Promise<void>,
  callControlId: string,
): Promise<Hangup> {
  try {
    await endCall(callControlId);
    return { kind: 'hung_up' };
  } catch (error) {
    if (!(error instanceof ProviderApiError)) throw error;
    if (error.status === 422 && error.code === CALL_ALREADY_ENDED) return { kind: 'already_ended' };
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      return { kind: 'refused', status: error.status, code: error.code };
    }
    throw error;
  }
}

/** Notification copy; no phone number other than the emergency short code itself. */
export function blockedNotice(
  reason: BlockReason,
  code: string | null,
): { title: string; body: string } {
  if (reason === 'emergency') {
    return {
      title: `A call to ${code ?? 'an emergency number'} was blocked: KNOQRA can't place emergency calls.`,
      body: EMERGENCY_CALL_MESSAGE,
    };
  }
  return {
    title: 'A call that did not start in KNOQRA was ended.',
    body: 'Calls on this workspace’s Telnyx connection are placed from the KNOQRA dialer.',
  };
}

/**
 * Records the block once, in one tenant transaction: marks the raw event processed, then writes
 * the audit row and a notification to each owner. The raw-event update is the gate: when the
 * webhook fast path and the queue both get here, only the first writes. Returns whether it wrote.
 */
async function recordBlocked(
  ctx: GuardContext,
  orgId: string,
  start: TelnyxOutboundStart,
  reason: BlockReason,
  code: string | null,
  hangup: 'hung_up' | 'already_ended',
): Promise<boolean> {
  return withTenant(ctx.db, orgId, async (tx) => {
    const claimed = await tx
      .update(providerEventRaw)
      .set({
        status: 'processed',
        processedAt: new Date(),
        parkReason: null,
        organizationId: attributedTo(orgId),
      })
      .where(
        and(
          eq(providerEventRaw.id, ctx.rawEventId),
          inArray(providerEventRaw.status, ['pending', 'parked']),
        ),
      )
      .returning({ id: providerEventRaw.id });
    if (claimed.length === 0) return false;
    await tx.insert(auditEvent).values({
      organizationId: orgId,
      actorUserId: null,
      action: 'call.blocked',
      entityType: 'call',
      entityId: null,
      outcome: 'denied',
      // Ids and enums only: the emergency short code, never the caller's or callee's number.
      metadata: {
        reason,
        ...(code === null ? {} : { code }),
        provider: TELNYX,
        providerCallId: start.callControlId,
        rawEventId: ctx.rawEventId,
        hangup,
      },
    });
    const owners = await workspaceOwnerIds(tx, orgId);
    if (owners.length > 0) {
      const notice = blockedNotice(reason, code);
      await tx
        .insert(notification)
        .values(
          owners.map((userId) => ({
            organizationId: orgId,
            userId,
            kind: 'system' as const,
            title: notice.title,
            body: notice.body,
            refType: 'call_blocked',
            refId: null,
            dedupeKey: `call_blocked:${TELNYX}:${start.callControlId}`,
          })),
        )
        .onConflictDoNothing({
          target: [notification.organizationId, notification.userId, notification.dedupeKey],
        });
    }
    return true;
  });
}
