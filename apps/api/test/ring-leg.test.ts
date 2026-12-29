import { env } from 'cloudflare:workers';
import { newId } from '@knoqra/core';
import { call, callEvent, callRoute, providerEventRaw, providerNumberRoute } from '@knoqra/db';
import { TelnyxApiError, TelnyxWebhookAdapter, telnyxCallLeg } from '@knoqra/providers';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { type ApiExtension, withExtensions } from '../src/extensions';
import { logger } from '../src/lib/logger';
import { handleProviderEvents } from '../src/queue/consumer';
import { ingestWebhook } from '../src/routes/webhooks';
import {
  get,
  saveTelnyxCredential,
  seedSyncedNumber,
  signUp,
  uniqueEmail,
  usNumber,
  withAdminDb,
} from './helpers';

/*
 * The core's side of a ring leg (ApiExtension.ringLeg, events/ring-leg.ts): a leg an edition
 * placed itself to ring a workspace's login for an inbound call. A stub edition stands in for
 * KNOQRA Cloud: its "application" is RING_APP, and its ring legs carry `test-ring:<caller's id>`.
 * Signed Telnyx events go through `ingestWebhook` with a recording queue double, then
 * `handleProviderEvents` gets a hand-built batch.
 */

afterEach(() => vi.restoreAllMocks());

type Envelope<T> = { data: T | null };

const RING_APP = 'ring-app-1';
const RING = 'test-ring:';

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
};
const adapter = new TelnyxWebhookAdapter({
  publicKeyBase64: toBase64(
    new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer),
  ),
});

async function signedHeaders(body: Uint8Array): Promise<Headers> {
  const timestamp = Math.floor(Date.now() / 1000);
  const prefix = new TextEncoder().encode(`${timestamp}|`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix, 0);
  message.set(body, prefix.length);
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, keys.privateKey, message);
  return new Headers({
    'telnyx-signature-ed25519': toBase64(new Uint8Array(sig)),
    'telnyx-timestamp': String(timestamp),
  });
}

const callControlId = () => `v3:${crypto.randomUUID()}`;
const T0 = Date.now();
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

interface Leg {
  id: string;
  from: string;
  to: string;
  direction: 'incoming' | 'outgoing';
  clientState?: string;
  connectionId?: string;
}

type LegEventType = 'call.initiated' | 'call.answered' | 'call.hangup';

function legEvent(type: LegEventType, leg: Leg, opts: { at?: number; cause?: string } = {}) {
  return JSON.stringify({
    data: {
      id: crypto.randomUUID(),
      event_type: type,
      occurred_at: at(opts.at ?? 0),
      record_type: 'event',
      payload: {
        call_control_id: leg.id,
        call_leg_id: `leg-${leg.id}`,
        call_session_id: `session-${leg.id}`,
        client_state: leg.clientState ? btoa(leg.clientState) : null,
        connection_id: leg.connectionId ?? RING_APP,
        direction: leg.direction,
        from: leg.from,
        to: leg.to,
        ...(opts.cause ? { hangup_cause: opts.cause } : {}),
        start_time: at(0),
      },
    },
  });
}

interface Workspace {
  orgId: string;
  number: string;
}

/** A workspace that owns `number` by the database's rules: its route, and its last sync. */
async function workspace(label: string): Promise<Workspace> {
  const cookie = await signUp(uniqueEmail(label));
  const me = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
  }>;
  const orgId = me.data?.organization.id;
  if (!orgId) throw new Error('no active organization');
  const number = usNumber();
  await saveTelnyxCredential(orgId, number);
  await withAdminDb(async (db) => {
    await db
      .delete(providerNumberRoute)
      .where(and(eq(providerNumberRoute.provider, 'telnyx'), eq(providerNumberRoute.e164, number)));
    await db
      .insert(providerNumberRoute)
      .values({ provider: 'telnyx', e164: number, organizationId: orgId });
  });
  await seedSyncedNumber(orgId, number);
  return { orgId, number };
}

/**
 * An edition whose ring legs are the legs on RING_APP with a `test-ring:` client state. It ends
 * the caller's leg with `endCaller` (recorded first), and ends any untraced call (recorded), as
 * KNOQRA Cloud does on its platform connection.
 */
function ringEdition(endCaller: (id: string) => Promise<void> = async () => undefined) {
  const endedCallers: string[] = [];
  const untraced: string[] = [];
  const queued: unknown[] = [];
  const extension: ApiExtension = {
    name: 'test-ring-edition',
    ringLeg: (_env, body) => {
      const leg = telnyxCallLeg(body);
      if (leg?.connectionId !== RING_APP || !leg.clientState?.startsWith(RING)) return null;
      const callerCallId = leg.clientState.slice(RING.length);
      return {
        callerCallId,
        endCaller: async () => {
          endedCallers.push(callerCallId);
          await endCaller(callerCallId);
        },
      };
    },
    untracedCallHangUp: () => async (id) => void untraced.push(id),
  };
  const base = withExtensions(env as unknown as Env, [extension]);
  const queue = { send: async (m: unknown) => void queued.push(m) };
  return {
    endedCallers,
    untraced,
    env: { ...base, PROVIDER_EVENTS: queue } as unknown as Env,
  };
}

/** No Telnyx request is expected: the stub edition ends calls itself. */
const noNetwork = (async (input: RequestInfo | URL) => {
  throw new Error(`unexpected network call: ${String(input)}`);
}) as typeof fetch;

async function ingest(
  body: string,
  opts: Parameters<typeof ingestWebhook>[4] = {},
): Promise<string> {
  const sent: string[] = [];
  const spyEnv = {
    ...(env as unknown as Env),
    PROVIDER_EVENTS: { send: async (m: { rawEventId: string }) => void sent.push(m.rawEventId) },
  } as unknown as Env;
  const bytes = new TextEncoder().encode(body);
  const result = await ingestWebhook(spyEnv, adapter, await signedHeaders(bytes), bytes, opts);
  expect(result).toEqual({ status: 200, duplicate: false });
  const rawEventId = sent[0];
  if (!rawEventId) throw new Error('nothing queued');
  return rawEventId;
}

async function consume(rawEventId: string, queueEnv: Env) {
  const acked: string[] = [];
  const retried: { id: string; delaySeconds?: number }[] = [];
  const batch = {
    queue: 'knoqra-provider-events',
    messages: [
      {
        id: rawEventId,
        timestamp: new Date(),
        attempts: 1,
        body: { rawEventId },
        ack: () => acked.push(rawEventId),
        retry: (opts?: { delaySeconds?: number }) =>
          retried.push({ id: rawEventId, delaySeconds: opts?.delaySeconds }),
      },
    ],
  } as unknown as MessageBatch<{ rawEventId: string }>;
  await handleProviderEvents(batch, queueEnv, { fetch: noNetwork });
  return { acked, retried };
}

/** Delivers one event on the shared URL and runs the queue on it. */
async function deliver(body: string, queueEnv: Env) {
  const rawEventId = await ingest(body);
  return { rawEventId, ...(await consume(rawEventId, queueEnv)) };
}

const rawRow = async (id: string) =>
  (
    await withAdminDb((db) => db.select().from(providerEventRaw).where(eq(providerEventRaw.id, id)))
  )[0];

const callsOf = (orgId: string) =>
  withAdminDb((db) => db.select().from(call).where(eq(call.organizationId, orgId)));

const signalsOf = (callId: string) =>
  withAdminDb((db) =>
    db
      .select({ signal: callEvent.signal, stateAfter: callEvent.stateAfter })
      .from(callEvent)
      .where(eq(callEvent.callId, callId))
      .orderBy(asc(callEvent.occurredAt), asc(callEvent.id)),
  ).then((rows) => rows.map((r) => `${r.signal}>${r.stateAfter}`));

/** An inbound call to `ws`'s number, held on RING_APP, already recorded (ringing), and its ring leg. */
async function ringingCall(ws: Workspace, edition: ReturnType<typeof ringEdition>) {
  const caller = usNumber();
  const callerLeg: Leg = {
    id: callControlId(),
    from: caller,
    to: ws.number,
    direction: 'incoming',
  };
  const ringLeg: Leg = {
    id: callControlId(),
    from: caller,
    to: 'sip:gencredtest@sip.telnyx.com',
    direction: 'outgoing',
    clientState: `${RING}${callerLeg.id}`,
  };
  await deliver(legEvent('call.initiated', callerLeg), edition.env);
  const [row] = await callsOf(ws.orgId);
  if (!row) throw new Error('the inbound call was not recorded');
  expect(row).toMatchObject({ direction: 'inbound', state: 'ringing' });
  return { caller, callerLeg, ringLeg, callId: row.id };
}

const callRow = async (id: string) =>
  (await withAdminDb((db) => db.select().from(call).where(eq(call.id, id))))[0];

describe('a ring leg: the call guard', () => {
  it('lets the leg through and records its start in the workspace, with no hang-up', async () => {
    const ws = await workspace('ring-start');
    const edition = ringEdition();
    const { ringLeg, callId } = await ringingCall(ws, edition);

    const start = await deliver(legEvent('call.initiated', ringLeg, { at: 1 }), edition.env);
    expect(start.acked).toEqual([start.rawEventId]);
    expect(edition.untraced).toEqual([]);
    expect(edition.endedCallers).toEqual([]);
    // Processed, and the delivery (it holds the caller's number) now belongs to the workspace.
    expect(await rawRow(start.rawEventId)).toMatchObject({
      status: 'processed',
      organizationId: ws.orgId,
    });
    expect(await callRow(callId)).toMatchObject({ state: 'ringing', answeredAt: null });
    expect(await signalsOf(callId)).toEqual(['ringing>ringing']);
  });

  it('still ends a leg with the ring client state on any other connection', async () => {
    const ws = await workspace('ring-other-connection');
    const edition = ringEdition();
    const { ringLeg, callId } = await ringingCall(ws, edition);
    // A browser login on a shared connection can set any client state: not the edition's leg.
    const spoofed: Leg = { ...ringLeg, id: callControlId(), connectionId: '1234567890' };

    const start = await deliver(legEvent('call.initiated', spoofed, { at: 1 }), edition.env);
    expect(start.acked).toEqual([start.rawEventId]);
    expect(edition.untraced).toEqual([spoofed.id]);
    expect(await rawRow(start.rawEventId)).toMatchObject({ status: 'processed' });
    // Its hang-up stands for nothing: the inbound call keeps ringing.
    const end = await deliver(
      legEvent('call.hangup', spoofed, { at: 2, cause: 'normal_clearing' }),
      edition.env,
    );
    expect(end.acked).toEqual([end.rawEventId]);
    expect(edition.endedCallers).toEqual([]);
    expect(await callRow(callId)).toMatchObject({ state: 'ringing' });
  });

  it('never takes an event on a per-connection URL for a ring leg', async () => {
    const ws = await workspace('ring-connection-url');
    const edition = ringEdition();
    const { ringLeg, callId } = await ringingCall(ws, edition);

    const rawEventId = await ingest(legEvent('call.hangup', ringLeg, { at: 3, cause: 'timeout' }), {
      organizationId: ws.orgId,
    });
    expect(await consume(rawEventId, edition.env)).toEqual({ acked: [rawEventId], retried: [] });
    expect(edition.endedCallers).toEqual([]);
    expect(await rawRow(rawEventId)).toMatchObject({
      status: 'parked',
      parkReason: 'unknown_call',
    });
    expect(await callRow(callId)).toMatchObject({ state: 'ringing' });
  });
});

describe('a ring leg: the inbound call it stands for', () => {
  it('connects the call on its answer; the caller’s own leg ends it', async () => {
    const ws = await workspace('ring-answer');
    const edition = ringEdition();
    const { callerLeg, ringLeg, callId } = await ringingCall(ws, edition);
    await deliver(legEvent('call.initiated', ringLeg, { at: 1 }), edition.env);

    const answered = await deliver(legEvent('call.answered', ringLeg, { at: 5 }), edition.env);
    expect(answered.acked).toEqual([answered.rawEventId]);
    const connected = await callRow(callId);
    expect(connected).toMatchObject({ state: 'connected', providerCallId: callerLeg.id });
    expect(connected?.answeredAt?.toISOString()).toBe(at(5));

    // The login hangs up: the caller's leg is ended too, and its own hang-up ends the call.
    await deliver(
      legEvent('call.hangup', ringLeg, { at: 70, cause: 'normal_clearing' }),
      edition.env,
    );
    expect(edition.endedCallers).toEqual([callerLeg.id]);
    expect(await callRow(callId)).toMatchObject({ state: 'connected' });
    await deliver(
      legEvent('call.hangup', callerLeg, { at: 70, cause: 'normal_clearing' }),
      edition.env,
    );
    expect(await callRow(callId)).toMatchObject({ state: 'completed', billableSeconds: 65 });
    expect(await signalsOf(callId)).toEqual([
      'ringing>ringing',
      'ring:answered>connected',
      'hangup:normal>completed',
    ]);
    expect(edition.untraced).toEqual([]);
  });

  it('records a missed call when nobody answers, and ends the caller’s leg once', async () => {
    const ws = await workspace('ring-timeout');
    const edition = ringEdition();
    const { callerLeg, ringLeg, callId } = await ringingCall(ws, edition);
    await deliver(legEvent('call.initiated', ringLeg, { at: 1 }), edition.env);

    const timeout = legEvent('call.hangup', ringLeg, { at: 31, cause: 'timeout' });
    const ended = await deliver(timeout, edition.env);
    expect(ended.acked).toEqual([ended.rawEventId]);
    expect(edition.endedCallers).toEqual([callerLeg.id]);
    const missed = await callRow(callId);
    expect(missed).toMatchObject({ state: 'no_answer', answeredAt: null, billableSeconds: 0 });
    expect(missed?.endedAt?.toISOString()).toBe(at(31));

    // The caller's own hang-up follows a second later: nothing changes. (A later time keeps the
    // signal order fixed; at the same second the order would fall to the random event id.)
    await deliver(
      legEvent('call.hangup', callerLeg, { at: 32, cause: 'normal_clearing' }),
      edition.env,
    );
    expect(edition.endedCallers).toEqual([callerLeg.id]);
    expect(await callRow(callId)).toMatchObject({ state: 'no_answer' });
    expect(await signalsOf(callId)).toEqual([
      'ringing>ringing',
      'ring:hangup:no_answer>no_answer',
      'hangup:normal>no_answer',
    ]);
  });

  it('leaves alone a caller who hung up while it rang', async () => {
    const ws = await workspace('ring-caller-left');
    const edition = ringEdition();
    const { callerLeg, ringLeg, callId } = await ringingCall(ws, edition);
    await deliver(legEvent('call.initiated', ringLeg, { at: 1 }), edition.env);

    await deliver(
      legEvent('call.hangup', callerLeg, { at: 9, cause: 'originator_cancel' }),
      edition.env,
    );
    expect(await callRow(callId)).toMatchObject({ state: 'canceled', answeredAt: null });
    // Telnyx then ends the ring leg: the caller's leg has already ended, and the call is final.
    const end = await deliver(
      legEvent('call.hangup', ringLeg, { at: 9, cause: 'originator_cancel' }),
      edition.env,
    );
    expect(end.acked).toEqual([end.rawEventId]);
    expect(edition.endedCallers).toEqual([]);
    expect(await rawRow(end.rawEventId)).toMatchObject({
      status: 'processed',
      organizationId: ws.orgId,
    });
    expect(await signalsOf(callId)).toEqual(['ringing>ringing', 'hangup:canceled>canceled']);
  });

  it('records a declined ring as the call’s end', async () => {
    const ws = await workspace('ring-declined');
    const edition = ringEdition();
    const { callerLeg, ringLeg, callId } = await ringingCall(ws, edition);

    await deliver(legEvent('call.hangup', ringLeg, { at: 4, cause: 'call_rejected' }), edition.env);
    expect(edition.endedCallers).toEqual([callerLeg.id]);
    expect(await callRow(callId)).toMatchObject({ state: 'busy', answeredAt: null });
  });

  it('counts a caller leg that already ended as ended, and retries a failed hang-up', async () => {
    const ws = await workspace('ring-caller-gone');
    let answer: Error | null = new TelnyxApiError(503, 'unknown');
    const edition = ringEdition(async () => {
      if (answer) throw answer;
    });
    const { callerLeg, ringLeg, callId } = await ringingCall(ws, edition);

    const rawEventId = await ingest(legEvent('call.hangup', ringLeg, { at: 6, cause: 'timeout' }));
    // Telnyx failed: the event is retried, and the call is left as it was.
    const first = await consume(rawEventId, edition.env);
    expect(first.acked).toEqual([]);
    expect(first.retried).toHaveLength(1);
    expect(await callRow(callId)).toMatchObject({ state: 'ringing' });

    // The caller hung up meanwhile: Telnyx answers that the call already ended.
    answer = new TelnyxApiError(422, '90018');
    expect(await consume(rawEventId, edition.env)).toEqual({ acked: [rawEventId], retried: [] });
    expect(edition.endedCallers).toEqual([callerLeg.id, callerLeg.id]);
    expect(await callRow(callId)).toMatchObject({ state: 'no_answer' });
  });

  it('reports a hang-up of the caller’s leg that Telnyx refuses, and still records the call', async () => {
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const ws = await workspace('ring-hangup-refused');
    const edition = ringEdition(async () => {
      throw new TelnyxApiError(403, '10010');
    });
    const { callerLeg, ringLeg, callId } = await ringingCall(ws, edition);

    const end = await deliver(
      legEvent('call.hangup', ringLeg, { at: 31, cause: 'timeout' }),
      edition.env,
    );
    // A refusal no retry changes: logged and reported, and the event is not retried.
    expect(end).toMatchObject({ acked: [end.rawEventId], retried: [] });
    expect(edition.endedCallers).toEqual([callerLeg.id]);
    expect(errors.mock.calls.filter(([msg]) => msg === 'call.ring_caller_hangup_refused')).toEqual([
      ['call.ring_caller_hangup_refused', expect.objectContaining({ status: 403, code: '10010' })],
    ]);
    expect(await callRow(callId)).toMatchObject({ state: 'no_answer' });
  });

  it('never stands for, or ends, a call that is not inbound', async () => {
    const ws = await workspace('ring-outbound');
    const edition = ringEdition();
    // An outbound call on the line, known by its Telnyx leg.
    const outboundLeg = callControlId();
    const callId = newId('cl');
    const clientState = crypto.randomUUID().replaceAll('-', '');
    await withAdminDb(async (db) => {
      await db.insert(call).values({
        id: callId,
        organizationId: ws.orgId,
        userId: `user_dialer_${crypto.randomUUID().slice(0, 8)}`,
        direction: 'outbound',
        state: 'ringing',
        fromE164: ws.number,
        toE164: usNumber(),
        provider: 'telnyx',
        providerCallId: outboundLeg,
        clientState,
      });
      await db.insert(callRoute).values({
        clientState,
        organizationId: ws.orgId,
        callId,
        provider: 'telnyx',
        providerCallId: outboundLeg,
      });
    });
    const ringLeg: Leg = {
      id: callControlId(),
      from: usNumber(),
      to: 'sip:gencredtest@sip.telnyx.com',
      direction: 'outgoing',
      clientState: `${RING}${outboundLeg}`,
    };

    const answered = await deliver(legEvent('call.answered', ringLeg, { at: 2 }), edition.env);
    expect(answered.acked).toEqual([answered.rawEventId]);
    const end = await deliver(
      legEvent('call.hangup', ringLeg, { at: 3, cause: 'timeout' }),
      edition.env,
    );
    expect(end.acked).toEqual([end.rawEventId]);
    expect(edition.endedCallers).toEqual([]);
    expect(await callRow(callId)).toMatchObject({ state: 'ringing', answeredAt: null });
    expect(await signalsOf(callId)).toEqual([]);
  });

  it('retries an event that comes before its inbound call, ending the caller’s leg first', async () => {
    const ws = await workspace('ring-early');
    const edition = ringEdition();
    const caller = usNumber();
    const callerLeg: Leg = {
      id: callControlId(),
      from: caller,
      to: ws.number,
      direction: 'incoming',
    };
    const ringLeg: Leg = {
      id: callControlId(),
      from: caller,
      to: 'sip:gencredtest@sip.telnyx.com',
      direction: 'outgoing',
      clientState: `${RING}${callerLeg.id}`,
    };

    const start = await ingest(legEvent('call.initiated', ringLeg, { at: 1 }));
    const early = await consume(start, edition.env);
    expect(early).toEqual({ acked: [], retried: [{ id: start, delaySeconds: 2 }] });
    expect(await rawRow(start)).toMatchObject({ status: 'pending' });
    const hangup = await ingest(legEvent('call.hangup', ringLeg, { at: 30, cause: 'timeout' }));
    expect((await consume(hangup, edition.env)).retried).toHaveLength(1);
    expect(edition.endedCallers).toEqual([callerLeg.id]);

    // The inbound call is recorded; the retries now apply.
    await deliver(legEvent('call.initiated', callerLeg), edition.env);
    expect(await consume(start, edition.env)).toEqual({ acked: [start], retried: [] });
    expect(await consume(hangup, edition.env)).toEqual({ acked: [hangup], retried: [] });
    const [row] = await callsOf(ws.orgId);
    expect(row).toMatchObject({ state: 'no_answer', answeredAt: null });
    expect(await rawRow(start)).toMatchObject({ status: 'processed', organizationId: ws.orgId });
  });

  it('without an edition that places ring legs, treats the leg as any untraced call', async () => {
    const ws = await workspace('ring-no-edition');
    const edition = ringEdition();
    const { ringLeg, callId } = await ringingCall(ws, edition);
    const plain = { ...(env as unknown as Env), PROVIDER_EVENTS: edition.env.PROVIDER_EVENTS };

    const answered = await deliver(legEvent('call.answered', ringLeg, { at: 5 }), plain as Env);
    expect(await rawRow(answered.rawEventId)).toMatchObject({
      status: 'parked',
      parkReason: 'unknown_call',
    });
    expect(await callRow(callId)).toMatchObject({ state: 'ringing' });
  });
});
