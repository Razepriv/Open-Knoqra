import { env } from 'cloudflare:workers';
import { call, callEvent, providerEventRaw, providerNumberRoute } from '@knoqra/db';
import { TelnyxWebhookAdapter } from '@knoqra/providers';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { type ApiExtension, type AppliedCallEvent, withExtensions } from '../src/extensions';
import { logger } from '../src/lib/logger';
import {
  CALL_NOT_YET_KNOWN_MAX_ATTEMPTS,
  callKeyOf,
  handleProviderEvents,
  processRawEvent,
} from '../src/queue/consumer';
import { applyNow, callEventFastPath, isFastCallEvent } from '../src/queue/fast-path';
import { ingestWebhook } from '../src/routes/webhooks';
import {
  get,
  saveTelnyxCredential,
  seedSyncedNumber,
  signUp,
  uniqueEmail,
  usNumber,
  withAdminDb,
  withAppDb,
} from './helpers';

/*
 * Real-time call events: the webhook's call fast path (queue/fast-path.ts) applies a call event
 * at once, the queue stays the backstop (its replay is a no-op), a batch runs its calls side by
 * side while each call keeps its order, and a hangup that beats its call's first event is retried,
 * never parked at once. Signed Telnyx events go through `ingestWebhook` with a recording queue
 * double; the queue runs on hand-built batches.
 */

afterEach(() => vi.restoreAllMocks());

type Envelope<T> = { data: T | null };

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
const T0 = Date.now() - 60_000;
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

interface Leg {
  id: string;
  /** Null when the caller shows no caller id (Telnyx then sends `"from": null`). */
  from: string | null;
  to: string;
}

type EventType = 'call.initiated' | 'call.answered' | 'call.hangup';

/**
 * A Telnyx event of an inbound call's own leg. Like Telnyx, the hangup and the answer name no
 * direction (normalize then reads the call as outbound, so neither can create the call).
 */
function inboundEvent(type: EventType, leg: Leg, opts: { at?: number; cause?: string } = {}) {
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
        client_state: null,
        connection_id: 'inbound-app-test',
        ...(type === 'call.initiated' ? { direction: 'incoming' } : {}),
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

/** A workspace that owns a Telnyx number by the database's rules: its route and its last sync. */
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

const newLeg = (ws: Workspace): Leg => ({ id: callControlId(), from: usNumber(), to: ws.number });

/** No Telnyx request is expected for inbound calls. */
const noNetwork = (async (input: RequestInfo | URL) => {
  throw new Error(`unexpected network call: ${String(input)}`);
}) as typeof fetch;

/** An edition that records every `afterCallApplied` (and whether it was lent a database). */
function recordingEdition() {
  const applied: { callId: string; to: string | null; ended: boolean; lentDb: boolean }[] = [];
  const extension: ApiExtension = {
    name: 'test-recording-edition',
    afterCallApplied: async (_env, event: AppliedCallEvent, hook) => {
      applied.push({
        callId: event.call.id,
        to: event.transition?.to ?? null,
        ended: event.ended,
        lentDb: hook?.db !== undefined,
      });
    },
  };
  return { applied, env: withExtensions(env as unknown as Env, [extension]) };
}

/** Stores one event (as the webhook route does) and returns its raw id; runs `afterStore` if given. */
async function ingest(
  body: string,
  afterStore?: (stored: { rawEventId: string; body: unknown }) => void,
): Promise<string> {
  const sent: string[] = [];
  const spyEnv = {
    ...(env as unknown as Env),
    PROVIDER_EVENTS: { send: async (m: { rawEventId: string }) => void sent.push(m.rawEventId) },
  } as unknown as Env;
  const bytes = new TextEncoder().encode(body);
  const result = await ingestWebhook(
    spyEnv,
    adapter,
    await signedHeaders(bytes),
    bytes,
    afterStore ? { afterStore } : {},
  );
  expect(result).toEqual({ status: 200, duplicate: false });
  const rawEventId = sent[0];
  if (!rawEventId) throw new Error('nothing queued');
  return rawEventId;
}

interface Retried {
  id: string;
  delaySeconds: number | undefined;
}

/** Runs the queue on one batch of these raw events, in this order. */
async function consume(ids: string[], queueEnv: Env = env as unknown as Env) {
  const acked: string[] = [];
  const retried: Retried[] = [];
  const waited: Promise<unknown>[] = [];
  const batch = {
    queue: 'knoqra-provider-events',
    messages: ids.map((rawEventId) => ({
      id: rawEventId,
      timestamp: new Date(),
      attempts: 1,
      body: { rawEventId },
      ack: () => acked.push(rawEventId),
      retry: (opts?: { delaySeconds?: number }) =>
        retried.push({ id: rawEventId, delaySeconds: opts?.delaySeconds }),
    })),
  } as unknown as MessageBatch<{ rawEventId: string }>;
  await handleProviderEvents(
    batch,
    queueEnv,
    { fetch: noNetwork },
    { waitUntil: (p) => void waited.push(p) },
  );
  // The side effects run in waitUntil: wait for them as the runtime would.
  await Promise.all(waited);
  return { acked, retried };
}

const rawRows = (ids: string[]) =>
  withAdminDb((db) => db.select().from(providerEventRaw).where(inArray(providerEventRaw.id, ids)));
const rawRow = async (id: string) => (await rawRows([id]))[0];

const callsOf = (orgId: string) =>
  withAdminDb((db) =>
    db.select().from(call).where(eq(call.organizationId, orgId)).orderBy(asc(call.createdAt)),
  );

const signalsOf = (callId: string) =>
  withAdminDb((db) =>
    db
      .select({ signal: callEvent.signal, stateAfter: callEvent.stateAfter })
      .from(callEvent)
      .where(eq(callEvent.callId, callId))
      .orderBy(asc(callEvent.occurredAt), asc(callEvent.id)),
  ).then((rows) => rows.map((r) => `${r.signal}>${r.stateAfter}`));

/** Puts a final row back to pending, as a second delivery racing the first would find it. */
const reopen = (id: string) =>
  withAdminDb((db) =>
    db
      .update(providerEventRaw)
      .set({ status: 'pending', processedAt: null })
      .where(eq(providerEventRaw.id, id)),
  );

describe('the call fast path', () => {
  it('applies an inbound call event at once, in waitUntil, and the queue then skips it', async () => {
    const ws = await workspace('fast-initiated');
    const leg = newLeg(ws);
    const tasks: Promise<unknown>[] = [];
    const fast = callEventFastPath(env as unknown as Env, 'telnyx', {
      waitUntil: (p) => void tasks.push(p),
      fetch: noNetwork,
    });

    const rawEventId = await ingest(inboundEvent('call.initiated', leg), fast);
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);

    const [row] = await callsOf(ws.orgId);
    expect(row).toMatchObject({ direction: 'inbound', state: 'ringing', providerCallId: leg.id });
    expect((await rawRow(rawEventId))?.status).toBe('processed');

    // The queue's own delivery of the same event: a final row, skipped and acked.
    expect(await consume([rawEventId])).toEqual({ acked: [rawEventId], retried: [] });
    expect(await callsOf(ws.orgId)).toHaveLength(1);
    expect(await signalsOf(row?.id ?? '')).toEqual(['ringing>ringing']);
  });

  it('is a no-op on replay: a second delivery of an applied event changes nothing', async () => {
    const ws = await workspace('fast-replay');
    const leg = newLeg(ws);
    const initiated = await ingest(inboundEvent('call.initiated', leg));
    const hangup = await ingest(
      inboundEvent('call.hangup', leg, { at: 9, cause: 'originator_cancel' }),
    );
    expect(await applyNow(env as unknown as Env, initiated, { fetch: noNetwork })).toBe(
      'processed',
    );
    expect(await applyNow(env as unknown as Env, hangup, { fetch: noNetwork })).toBe('processed');
    const [before] = await callsOf(ws.orgId);

    // The queue gets both events after the fast path made them final, and again with the rows
    // reopened (as a delivery racing the fast path would see them): the call_event key holds.
    expect(await consume([initiated, hangup])).toEqual({ acked: [initiated, hangup], retried: [] });
    await reopen(initiated);
    await reopen(hangup);
    expect(await consume([initiated, hangup])).toEqual({ acked: [initiated, hangup], retried: [] });

    const after = await callsOf(ws.orgId);
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual(before);
    expect(await signalsOf(before?.id ?? '')).toEqual([
      'ringing>ringing',
      'hangup:canceled>canceled',
    ]);
  });

  it('runs beside the queue on the same event: one call, one call_event', async () => {
    const ws = await workspace('fast-race');
    const leg = newLeg(ws);
    const initiated = await ingest(inboundEvent('call.initiated', leg));

    // The fast path and the queue claim the same pending row at the same time.
    const [fastOutcome, queued] = await Promise.all([
      applyNow(env as unknown as Env, initiated, { fetch: noNetwork }),
      consume([initiated]),
    ]);
    expect(['processed', 'skipped']).toContain(fastOutcome);
    expect(queued).toEqual({ acked: [initiated], retried: [] });

    const rows = await callsOf(ws.orgId);
    expect(rows).toHaveLength(1);
    expect(await signalsOf(rows[0]?.id ?? '')).toEqual(['ringing>ringing']);
    expect((await rawRow(initiated))?.status).toBe('processed');
  });

  it('only takes call events of real providers, never an emergency dial', () => {
    const e = env as unknown as Env;
    const leg = { id: callControlId(), from: usNumber(), to: usNumber() };
    const body = JSON.parse(inboundEvent('call.initiated', leg)) as unknown;
    expect(isFastCallEvent(e, 'telnyx', body)).toBe(true);
    expect(isFastCallEvent(e, 'fake', body)).toBe(false);
    const emergency = JSON.parse(
      inboundEvent('call.initiated', { ...leg, to: '911' }).replace('"incoming"', '"outgoing"'),
    ) as unknown;
    expect(isFastCallEvent(e, 'telnyx', emergency)).toBe(false);
    const message = {
      data: { id: 'x', event_type: 'message.received', occurred_at: at(0), payload: {} },
    };
    expect(isFastCallEvent(e, 'telnyx', message)).toBe(false);
  });

  it('tries a hangup again once its call appears, so the call ends at its real hangup time', async () => {
    const ws = await workspace('fast-hangup-first');
    const leg = newLeg(ws);
    const hangup = await ingest(
      inboundEvent('call.hangup', leg, { at: 7, cause: 'normal_clearing' }),
    );
    const initiated = await ingest(inboundEvent('call.initiated', leg));

    // The hangup's fast path runs first; while it waits, the call's own first event is applied.
    const outcome = await applyNow(env as unknown as Env, hangup, {
      fetch: noNetwork,
      sleep: async () => {
        expect(await applyNow(env as unknown as Env, initiated, { fetch: noNetwork })).toBe(
          'processed',
        );
      },
    });
    expect(outcome).toBe('processed');

    const [row] = await callsOf(ws.orgId);
    expect(row).toMatchObject({ state: 'canceled', answeredAt: null });
    expect(row?.endedAt?.toISOString()).toBe(at(7));
    expect(await signalsOf(row?.id ?? '')).toEqual(['ringing>ringing', 'hangup:normal>canceled']);
  });
});

describe('a call event before its call is known', () => {
  it('is retried with a delay, not parked, and ends the call once its first event is in', async () => {
    const ws = await workspace('hangup-before-initiated');
    const leg = newLeg(ws);
    const warn = vi.spyOn(logger, 'warn');
    const hangup = await ingest(
      inboundEvent('call.hangup', leg, { at: 12, cause: 'originator_cancel' }),
    );

    const first = await consume([hangup]);
    expect(first.acked).toEqual([]);
    expect(first.retried).toEqual([{ id: hangup, delaySeconds: 2 }]);
    expect(await rawRow(hangup)).toMatchObject({
      status: 'pending',
      attempts: 1,
      parkReason: null,
    });
    expect(warn).toHaveBeenCalledWith('call.not_yet_known', { rawEventId: hangup, attempts: 1 });
    expect(await callsOf(ws.orgId)).toEqual([]);

    const initiated = await ingest(inboundEvent('call.initiated', leg));
    expect(await consume([initiated])).toEqual({ acked: [initiated], retried: [] });
    expect(await consume([hangup])).toEqual({ acked: [hangup], retried: [] });

    const [row] = await callsOf(ws.orgId);
    // Missed: an inbound call that ended with no answer, at the caller's own hangup time.
    expect(row).toMatchObject({ direction: 'inbound', state: 'canceled', answeredAt: null });
    expect(row?.endedAt?.toISOString()).toBe(at(12));
    expect((await rawRow(hangup))?.status).toBe('processed');
  });

  it('keeps the order of one call inside a batch even when the hangup is listed first', async () => {
    const ws = await workspace('batch-order');
    const leg = newLeg(ws);
    const hangup = await ingest(
      inboundEvent('call.hangup', leg, { at: 5, cause: 'originator_cancel' }),
    );
    const initiated = await ingest(inboundEvent('call.initiated', leg));

    // Listed hangup first: it is retried (its call is not known yet), the initiated is applied.
    const first = await consume([hangup, initiated]);
    expect(first.acked).toEqual([initiated]);
    expect(first.retried.map((r) => r.id)).toEqual([hangup]);
    expect(await consume([hangup])).toEqual({ acked: [hangup], retried: [] });
    expect((await callsOf(ws.orgId))[0]).toMatchObject({ state: 'canceled', answeredAt: null });
  });

  it('is parked as unknown_call after a bounded number of tries', async () => {
    const leg = { id: callControlId(), from: usNumber(), to: usNumber() };
    const hangup = await ingest(
      inboundEvent('call.hangup', leg, { at: 3, cause: 'normal_clearing' }),
    );
    const delays: (number | undefined)[] = [];
    for (let attempt = 1; attempt < CALL_NOT_YET_KNOWN_MAX_ATTEMPTS; attempt++) {
      const { acked, retried } = await consume([hangup]);
      expect(acked).toEqual([]);
      delays.push(retried[0]?.delaySeconds);
    }
    expect(delays).toEqual([2, 4, 6, 8]);
    expect(await consume([hangup])).toEqual({ acked: [hangup], retried: [] });
    expect(await rawRow(hangup)).toMatchObject({
      status: 'parked',
      parkReason: 'unknown_call',
      attempts: CALL_NOT_YET_KNOWN_MAX_ATTEMPTS,
    });
  });

  /** Runs a hangup through the queue until its last try, which it acks. */
  async function lastTry(hangup: string) {
    for (let attempt = 1; attempt < CALL_NOT_YET_KNOWN_MAX_ATTEMPTS; attempt++) {
      const { acked } = await consume([hangup]);
      expect(acked).toEqual([]);
    }
    expect(await consume([hangup])).toEqual({ acked: [hangup], retried: [] });
  }

  it('records a missed call from the hangup on its last try, and a late start never rings it', async () => {
    const ws = await workspace('hangup-last-try');
    const leg = newLeg(ws);
    const hangup = await ingest(
      inboundEvent('call.hangup', leg, { at: 12, cause: 'originator_cancel' }),
    );
    await lastTry(hangup);

    const [row] = await callsOf(ws.orgId);
    expect(row).toMatchObject({
      direction: 'inbound',
      state: 'canceled',
      answeredAt: null,
      fromE164: leg.from,
      toE164: ws.number,
    });
    expect(row?.endedAt?.toISOString()).toBe(at(12));
    expect((await rawRow(hangup))?.status).toBe('processed');

    // The call's own first event, later still: it finds the ended call, which stays ended.
    const initiated = await ingest(inboundEvent('call.initiated', leg));
    expect(await consume([initiated])).toEqual({ acked: [initiated], retried: [] });
    const after = await callsOf(ws.orgId);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: row?.id, state: 'canceled', answeredAt: null });
  });

  it('never gives a last-try hangup to a workspace that only claimed the number', async () => {
    const cookie = await signUp(uniqueEmail('hangup-claimed-only'));
    const me = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
      organization: { id: string };
    }>;
    const orgId = me.data?.organization.id ?? '';
    const number = usNumber();
    // A route with no sync that shows the number: not proof of owning it (item 7's rule).
    await withAdminDb((db) =>
      db
        .insert(providerNumberRoute)
        .values({ provider: 'telnyx', e164: number, organizationId: orgId }),
    );
    const hangup = await ingest(
      inboundEvent('call.hangup', { id: callControlId(), from: usNumber(), to: number }, { at: 4 }),
    );
    await lastTry(hangup);
    expect(await rawRow(hangup)).toMatchObject({ status: 'parked', parkReason: 'unknown_call' });
    expect(await callsOf(orgId)).toEqual([]);
  });

  it('never makes an inbound call from a last-try hangup that says it is outgoing', async () => {
    const ws = await workspace('hangup-outgoing');
    const body = inboundEvent('call.hangup', newLeg(ws), { at: 4 }).replace(
      '"client_state":null',
      '"client_state":null,"direction":"outgoing"',
    );
    const hangup = await ingest(body);
    await lastTry(hangup);
    expect(await rawRow(hangup)).toMatchObject({ status: 'parked', parkReason: 'unknown_call' });
    expect(await callsOf(ws.orgId)).toEqual([]);
  });

  it('never makes an inbound call from the hangup of a dial whose start said it was outgoing', async () => {
    const ws = await workspace('hangup-blocked-dial');
    // A dial to the workspace's number with no client state, as the call guard sees and ends it.
    const leg = { id: callControlId(), from: usNumber(), to: ws.number };
    const started = await ingest(
      inboundEvent('call.initiated', leg).replace(
        '"direction":"incoming"',
        '"direction":"outgoing"',
      ),
    );
    await consume([started]);
    const hangup = await ingest(inboundEvent('call.hangup', leg, { at: 4 }));
    await lastTry(hangup);
    expect(await rawRow(hangup)).toMatchObject({ status: 'parked', parkReason: 'unknown_call' });
    expect(await callsOf(ws.orgId)).toEqual([]);
  });

  it('parks an event that carries a client state at once (it can never be an early inbound event)', async () => {
    const leg = { id: callControlId(), from: usNumber(), to: usNumber() };
    const body = inboundEvent('call.hangup', leg, { at: 3 }).replace(
      '"client_state":null',
      `"client_state":"${btoa('not-a-known-state')}"`,
    );
    const hangup = await ingest(body);
    expect(await consume([hangup])).toEqual({ acked: [hangup], retried: [] });
    expect(await rawRow(hangup)).toMatchObject({ status: 'parked', parkReason: 'unknown_call' });
  });
});

describe('an inbound call that shows no caller id', () => {
  it.each([
    ['withheld', null],
    ['blank', ''],
    ['anonymous', 'anonymous'],
    ['a SIP anonymous address', 'sip:Anonymous@anonymous.invalid'],
  ])('rings and records a call whose caller id is %s, with no caller', async (label, from) => {
    const ws = await workspace(`no-caller-${label.replaceAll(' ', '-')}`);
    const leg = { ...newLeg(ws), from };
    const initiated = await ingest(inboundEvent('call.initiated', leg));
    expect(await consume([initiated])).toEqual({ acked: [initiated], retried: [] });

    const [row] = await callsOf(ws.orgId);
    expect(row).toMatchObject({
      direction: 'inbound',
      state: 'ringing',
      fromE164: '',
      toE164: ws.number,
      contactId: null,
    });
    expect((await rawRow(initiated))?.status).toBe('processed');

    // Its hangup ends it as a missed call, like any other.
    const hangup = await ingest(
      inboundEvent('call.hangup', leg, { at: 6, cause: 'originator_cancel' }),
    );
    expect(await consume([hangup])).toEqual({ acked: [hangup], retried: [] });
    expect((await callsOf(ws.orgId))[0]).toMatchObject({ state: 'canceled', answeredAt: null });
  });

  it('keeps a caller id that is a SIP address as it is', async () => {
    const ws = await workspace('sip-caller');
    const leg = { ...newLeg(ws), from: 'sip:alice@example.test' };
    const initiated = await ingest(inboundEvent('call.initiated', leg));
    expect(await consume([initiated])).toEqual({ acked: [initiated], retried: [] });
    expect((await callsOf(ws.orgId))[0]).toMatchObject({ fromE164: 'sip:alice@example.test' });
  });
});

describe('a queue batch', () => {
  it('runs its calls side by side, each call in order, with side effects in order per call', async () => {
    const ws = await workspace('batch-concurrent');
    const edition = recordingEdition();
    const legs = Array.from({ length: 6 }, () => newLeg(ws));
    const perLeg = await Promise.all(
      legs.map(async (leg, i) => ({
        leg,
        initiated: await ingest(inboundEvent('call.initiated', leg, { at: i })),
        answered: await ingest(inboundEvent('call.answered', leg, { at: i + 10 })),
        hangup: await ingest(
          inboundEvent('call.hangup', leg, { at: i + 40, cause: 'normal_clearing' }),
        ),
      })),
    );
    // Interleaved, as Telnyx's events of six calls arrive: every call's events stay in order.
    const ids = [
      ...perLeg.map((p) => p.initiated),
      ...perLeg.map((p) => p.answered),
      ...perLeg.map((p) => p.hangup),
    ];

    const { acked, retried } = await consume(ids, edition.env);
    expect(retried).toEqual([]);
    expect([...acked].sort()).toEqual([...ids].sort());

    const rows = await callsOf(ws.orgId);
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row).toMatchObject({ state: 'completed' });
      expect(row.answeredAt).not.toBeNull();
      expect(await signalsOf(row.id)).toEqual([
        'ringing>ringing',
        'answered>connected',
        'hangup:normal>completed',
      ]);
      // The side effects of one call ran in its events' order, on the queue's own pool.
      expect(edition.applied.filter((a) => a.callId === row.id).map((a) => a.to)).toEqual([
        'ringing',
        'connected',
        'completed',
      ]);
    }
    expect(edition.applied.every((a) => a.lentDb)).toBe(true);
  });

  it('groups a call by its provider call id', () => {
    const e = env as unknown as Env;
    const leg = { id: callControlId(), from: usNumber(), to: usNumber() };
    const other = { ...leg, id: callControlId() };
    const key = (body: string) => callKeyOf(e, 'telnyx', JSON.parse(body) as unknown);
    expect(key(inboundEvent('call.initiated', leg))).toBe(`call:telnyx:${leg.id}`);
    expect(key(inboundEvent('call.hangup', leg))).toBe(`call:telnyx:${leg.id}`);
    expect(key(inboundEvent('call.hangup', other))).not.toBe(key(inboundEvent('call.hangup', leg)));
    expect(callKeyOf(e, 'telnyx', { not: 'an event' })).toBeNull();
  });

  it('lets processRawEvent run the side effects elsewhere when asked', async () => {
    const ws = await workspace('run-after');
    const edition = recordingEdition();
    const leg = newLeg(ws);
    const initiated = await ingest(inboundEvent('call.initiated', leg));
    const deferred: (() => Promise<void>)[] = [];
    const outcome = await withAppDb((db) =>
      processRawEvent(db, edition.env, initiated, { fetch: noNetwork }, (after) =>
        deferred.push(after),
      ),
    );
    expect(outcome).toBe('processed');
    expect(edition.applied).toEqual([]);
    expect(deferred).toHaveLength(1);
  });
});
