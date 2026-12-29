import { env } from 'cloudflare:workers';
import {
  auditEvent,
  call,
  callEvent,
  callRoute,
  ledgerEntry,
  member,
  type NewCall,
  notification,
  providerEventRaw,
  providerNumberRoute,
  withTenant,
} from '@knoqra/db';
import { TelnyxWebhookAdapter } from '@knoqra/providers';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import {
  blockedNotice,
  guardOutboundCall,
  presentedCallerId,
  sameDestination,
} from '../src/events/call-guard';
import { type ApiExtension, withExtensions } from '../src/extensions';
import { logger } from '../src/lib/logger';
import { handleProviderEvents } from '../src/queue/consumer';
import { emergencyFastPath, ingestWebhook } from '../src/routes/webhooks';
import { ensureWallet, reserve } from '../src/services/ledger';
import {
  cancelThroughRoutes,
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
 * The call guard end to end, without the Workers queue: a signed Telnyx `call.initiated` goes
 * through `ingestWebhook` with a recording queue double, then `handleProviderEvents` gets a
 * hand-built batch. Telnyx's hang-up endpoint is a fetch stand-in (no network in tests).
 */

afterEach(() => vi.restoreAllMocks());

type Envelope<T> = { data: T | null };
type Workspace = { orgId: string; userId: string; number: string; cookie: string };

/** saveTelnyxCredential's connection id. */
const CONNECTION_ID = '1234567890';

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

async function workspace(label: string, opts: { synced?: boolean } = {}): Promise<Workspace> {
  const cookie = await signUp(uniqueEmail(label));
  const body = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
    user: { id: string };
  }>;
  const orgId = body.data?.organization.id;
  const userId = body.data?.user.id;
  if (!orgId || !userId) throw new Error('no active organization');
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
  // The number sync brought it in: the workspace owns it.
  if (opts.synced !== false) await seedSyncedNumber(orgId, number);
  return { orgId, userId, number, cookie };
}

/**
 * A call the API authorized (as POST /calls leaves it): queued, unbound, with its route. `over`
 * changes the row, for an authorization that was later canceled or swept, or is old.
 */
async function authorizedCall(
  ws: Workspace,
  to: string,
  clientState = crypto.randomUUID(),
  over: Partial<NewCall> = {},
) {
  const id = `cl_${crypto.randomUUID().replace(/-/g, '')}`;
  await withAdminDb(async (db) => {
    await db.insert(call).values({
      id,
      organizationId: ws.orgId,
      userId: ws.userId,
      direction: 'outbound',
      state: 'queued',
      fromE164: ws.number,
      toE164: to,
      provider: 'telnyx',
      clientState,
      idempotencyKey: `idem_${id}`,
      ...over,
    });
    await db
      .insert(callRoute)
      .values({ clientState, organizationId: ws.orgId, callId: id, provider: 'telnyx' });
  });
  return { id, clientState };
}

const callRow = async (id: string) =>
  (await withAdminDb((db) => db.select().from(call).where(eq(call.id, id))))[0];

/**
 * An edition that can end calls on every connection but '999' (KNOQRA Cloud ends those on its
 * platform connection): records what it ended.
 */
function edition() {
  const ended: string[] = [];
  const extension: ApiExtension = {
    name: 'test-edition',
    untracedCallHangUp: (_env, untraced) =>
      untraced.connectionId === '999' ? null : async (id) => void ended.push(id),
  };
  return { ended, env: withExtensions(env as unknown as Env, [extension]) };
}

/** The queue path's guard run on its own, as two queue batches would run it side by side. */
const guardAlone = (body: string, fetchImpl: typeof fetch) =>
  withAppDb((db) =>
    guardOutboundCall(
      {
        env: env as unknown as Env,
        db,
        rawEventId: crypto.randomUUID(),
        connectorOrgId: null,
        fetch: fetchImpl,
      },
      'telnyx',
      JSON.parse(body),
    ),
  );

interface Initiated {
  id: string;
  to: string;
  from: string;
  clientState?: string | null;
  direction?: 'outgoing' | 'incoming' | null;
  connectionId?: string;
}

function initiated(spec: Initiated): string {
  const payload: Record<string, unknown> = {
    call_control_id: spec.id,
    call_leg_id: `leg-${spec.id}`,
    call_session_id: `session-${spec.id}`,
    client_state: spec.clientState ? btoa(spec.clientState) : null,
    connection_id: spec.connectionId ?? CONNECTION_ID,
    from: spec.from,
    to: spec.to,
    state: 'parked',
    start_time: new Date().toISOString(),
  };
  if (spec.direction !== null) payload.direction = spec.direction ?? 'outgoing';
  return JSON.stringify({
    data: {
      id: crypto.randomUUID(),
      event_type: 'call.initiated',
      occurred_at: new Date().toISOString(),
      record_type: 'event',
      payload,
    },
  });
}

/** A Telnyx hang-up stand-in: answers each hang-up with the next status (the last one repeats). */
function telnyxHangups(...statuses: { status: number; code?: string }[]) {
  const hungUp: string[] = [];
  const other: string[] = [];
  const answers = statuses.length > 0 ? statuses : [{ status: 200 }];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const match = /^\/v2\/calls\/([^/]+)\/actions\/hangup$/.exec(url.pathname);
    if (!match || init?.method !== 'POST') {
      other.push(url.pathname);
      return new Response('{}', { status: 500 });
    }
    hungUp.push(decodeURIComponent(match[1] as string));
    const answer = answers[Math.min(hungUp.length, answers.length) - 1] ?? { status: 200 };
    if (answer.status === 200) {
      return Response.json({ data: { result: 'ok' } });
    }
    return Response.json({ errors: [{ code: answer.code ?? '10001' }] }, { status: answer.status });
  }) as typeof fetch;
  return { impl, hungUp, other };
}

function queueSpy() {
  const sent: string[] = [];
  const over = {
    PROVIDER_EVENTS: { send: async (m: { rawEventId: string }) => void sent.push(m.rawEventId) },
  };
  return { sent, env: { ...(env as unknown as Env), ...over } as unknown as Env };
}

async function ingest(
  body: string,
  opts: Parameters<typeof ingestWebhook>[4] = {},
): Promise<string> {
  const spy = queueSpy();
  const bytes = new TextEncoder().encode(body);
  const result = await ingestWebhook(spy.env, adapter, await signedHeaders(bytes), bytes, opts);
  expect(result).toEqual({ status: 200, duplicate: false });
  const rawEventId = spy.sent[0];
  if (!rawEventId) throw new Error('nothing queued');
  return rawEventId;
}

async function consume(
  rawEventId: string,
  fetchImpl: typeof fetch,
  queueEnv: Env = env as unknown as Env,
) {
  const acked: string[] = [];
  const retried: string[] = [];
  const batch = {
    queue: 'knoqra-provider-events',
    messages: [
      {
        id: rawEventId,
        timestamp: new Date(),
        attempts: 1,
        body: { rawEventId },
        ack: () => acked.push(rawEventId),
        retry: () => retried.push(rawEventId),
      },
    ],
  } as unknown as MessageBatch<{ rawEventId: string }>;
  await handleProviderEvents(batch, queueEnv, { fetch: fetchImpl });
  return { acked, retried };
}

const rawRow = async (id: string) =>
  (
    await withAdminDb((db) => db.select().from(providerEventRaw).where(eq(providerEventRaw.id, id)))
  )[0];

const blockedAudits = (orgId: string) =>
  withAdminDb((db) =>
    db
      .select()
      .from(auditEvent)
      .where(and(eq(auditEvent.organizationId, orgId), eq(auditEvent.action, 'call.blocked'))),
  );

const notificationsOf = (orgId: string) =>
  withAdminDb((db) => db.select().from(notification).where(eq(notification.organizationId, orgId)));

const callsOf = (orgId: string) =>
  withAdminDb((db) => db.select().from(call).where(eq(call.organizationId, orgId)));

describe('call guard: emergency calls', () => {
  it('hangs up an outbound call to 911 once, records it and notifies the owner', async () => {
    const ws = await workspace('guard-911');
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '911', from: ws.number }));
    const telnyx = telnyxHangups();

    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([id]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });

    const audits = await blockedAudits(ws.orgId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      outcome: 'denied',
      actorUserId: null,
      entityType: 'call',
      metadata: { reason: 'emergency', code: '911', provider: 'telnyx', providerCallId: id },
    });
    expect(JSON.stringify(audits[0]?.metadata)).not.toContain(ws.number);

    const notes = await notificationsOf(ws.orgId);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      userId: ws.userId,
      kind: 'system',
      title: "A call to 911 was blocked: KNOQRA can't place emergency calls.",
    });
    // No call row and therefore no charge.
    expect(await callsOf(ws.orgId)).toEqual([]);

    // A redelivery of the same queue message is a no-op: no second hang-up, no second record.
    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([id]);
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);
    expect(await notificationsOf(ws.orgId)).toHaveLength(1);
  });

  it('hangs up 911 dialed as a SIP URI even with the client state of an authorized call', async () => {
    const ws = await workspace('guard-911-state');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({
        id,
        to: 'sip:+1911@sip.telnyx.com',
        from: ws.number,
        clientState: authorized.clientState,
      }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    expect((await blockedAudits(ws.orgId))[0]?.metadata).toMatchObject({ reason: 'emergency' });
    // The authorized call is left as it was: not bound to the blocked call.
    const [row] = await withAdminDb((db) =>
      db.select().from(call).where(eq(call.id, authorized.id)),
    );
    expect(row).toMatchObject({ providerCallId: null, state: 'queued' });
  });

  it('cuts an emergency call from the webhook fast path, and the queue then does nothing', async () => {
    const ws = await workspace('guard-fast');
    const id = callControlId();
    const telnyx = telnyxHangups();
    const tasks: Promise<unknown>[] = [];
    const rawEventId = await ingest(initiated({ id, to: '112', from: ws.number }), {
      afterStore: emergencyFastPath(env as unknown as Env, null, {
        waitUntil: (p) => tasks.push(p),
        fetch: telnyx.impl,
      }),
    });
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);

    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([id]);
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);
    expect(await notificationsOf(ws.orgId)).toHaveLength(1);
  });

  it('leaves every other event to the queue: the fast path schedules nothing', async () => {
    const ws = await workspace('guard-fast-skip');
    const tasks: Promise<unknown>[] = [];
    const afterStore = emergencyFastPath(env as unknown as Env, null, {
      waitUntil: (p) => tasks.push(p),
    });
    await ingest(initiated({ id: callControlId(), to: '+12025550123', from: ws.number }), {
      afterStore,
    });
    await ingest(
      initiated({ id: callControlId(), to: '911', from: ws.number, direction: 'incoming' }),
      { afterStore },
    );
    expect(tasks).toEqual([]);
  });
});

describe('call guard: calls the API did not authorize', () => {
  it('hangs up an outbound call without a client state, with a neutral notice', async () => {
    // A connection of the workspace's own: no edition marks it shared, so the caller id traces
    // the call (on a shared connection it would be untraced, see below).
    const ws = await workspace('guard-nostate');
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+442079460958', from: ws.number }));
    const telnyx = telnyxHangups();
    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([id]);
    expect((await blockedAudits(ws.orgId))[0]?.metadata).toMatchObject({ reason: 'unauthorized' });
    const [note] = await notificationsOf(ws.orgId);
    expect(note?.title).toBe(blockedNotice('unauthorized', null).title);
    expect(note?.title).not.toMatch(/911|emergency/i);
    expect(await callsOf(ws.orgId)).toEqual([]);
  });

  it('hangs up a call that reuses an authorized client state for another number', async () => {
    const ws = await workspace('guard-reuse');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+442079460958', from: ws.number, clientState: authorized.clientState }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    expect((await blockedAudits(ws.orgId))[0]?.metadata).toMatchObject({ reason: 'unauthorized' });
  });

  it('hangs up a call that carries the client state of an inbound call', async () => {
    const ws = await workspace('guard-inbound-state');
    const clientState = crypto.randomUUID();
    await withAdminDb(async (db) => {
      const callId = `cl_${crypto.randomUUID().replace(/-/g, '')}`;
      await db.insert(call).values({
        id: callId,
        organizationId: ws.orgId,
        userId: ws.userId,
        direction: 'inbound',
        state: 'ringing',
        fromE164: '+12025550123',
        toE164: ws.number,
        provider: 'telnyx',
        clientState,
      });
      await db
        .insert(callRoute)
        .values({ clientState, organizationId: ws.orgId, callId, provider: 'telnyx' });
    });
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: ws.number, clientState }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
  });
});

describe('call guard: calls it must never touch', () => {
  it('leaves an API-created outbound call to the call handler', async () => {
    const ws = await workspace('guard-api');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: ws.number, clientState: authorized.clientState }),
    );
    const telnyx = telnyxHangups();
    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([]);
    expect(telnyx.other).toEqual([]);
    const [row] = await withAdminDb((db) =>
      db.select().from(call).where(eq(call.id, authorized.id)),
    );
    expect(row?.providerCallId).toBe(id);
    expect(await blockedAudits(ws.orgId)).toEqual([]);
    expect(await notificationsOf(ws.orgId)).toEqual([]);
  });

  it('hangs up a call without its client state, even just after the API authorized one', async () => {
    // Every call the Desk and the app place carries its client state. A call without one shows a
    // caller id anyone on a shared connection can set, so it never takes an authorization.
    const ws = await workspace('guard-stateless');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+12025550123', from: ws.number }));
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: null, state: 'queued' });
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);
  });

  it('leaves an inbound call alone, even to an emergency-looking number', async () => {
    const ws = await workspace('guard-inbound');
    const telnyx = telnyxHangups();
    const ringing = await ingest(
      initiated({
        id: callControlId(),
        to: ws.number,
        from: '+12025550123',
        direction: 'incoming',
      }),
    );
    expect(await consume(ringing, telnyx.impl)).toEqual({ acked: [ringing], retried: [] });
    const odd = await ingest(
      initiated({ id: callControlId(), to: '911', from: ws.number, direction: 'incoming' }),
    );
    await consume(odd, telnyx.impl);
    expect(telnyx.hungUp).toEqual([]);
    expect(await blockedAudits(ws.orgId)).toEqual([]);
    const calls = await callsOf(ws.orgId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ direction: 'inbound', state: 'ringing' });
  });

  it('never hands an inbound call to a workspace whose route has no number behind it', async () => {
    // A route claimed from a typed caller id, or kept after the number left: not proof of owning it.
    const claimer = await workspace('guard-inbound-claim', { synced: false });
    const rawEventId = await ingest(
      initiated({
        id: callControlId(),
        to: claimer.number,
        from: '+12025550123',
        direction: 'incoming',
      }),
    );
    await consume(rawEventId, telnyxHangups().impl);
    expect(await callsOf(claimer.orgId)).toEqual([]);
    expect(await rawRow(rawEventId)).toMatchObject({
      status: 'parked',
      parkReason: 'unknown_call',
    });
  });

  it('never acts on a call.initiated without a direction', async () => {
    const ws = await workspace('guard-nodirection');
    const rawEventId = await ingest(
      initiated({ id: callControlId(), to: '911', from: ws.number, direction: null }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([]);
    expect(await blockedAudits(ws.orgId)).toEqual([]);
  });

  it('never acts for another workspace when the caller id is spoofed', async () => {
    const victim = await workspace('guard-victim');
    const errors = vi.spyOn(logger, 'error');
    const rawEventId = await ingest(
      initiated({ id: callControlId(), to: '911', from: victim.number, connectionId: '999' }),
    );
    const telnyx = telnyxHangups();
    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([]);
    expect(await blockedAudits(victim.orgId)).toEqual([]);
    expect(await notificationsOf(victim.orgId)).toEqual([]);
    expect(errors).toHaveBeenCalledWith('call_guard.no_workspace', expect.anything());
  });
});

describe('call guard: one authorization admits one call', () => {
  it('admits one of two calls with the same client state, even before either is applied', async () => {
    const ws = await workspace('guard-race');
    const authorized = await authorizedCall(ws, '+12025550123');
    const telnyx = telnyxHangups();
    const first = callControlId();
    const second = callControlId();
    const dial = (id: string) =>
      initiated({ id, to: '+12025550123', from: ws.number, clientState: authorized.clientState });
    // Two queue batches, each at the guard before any call handler ran.
    expect(await guardAlone(dial(first), telnyx.impl)).toEqual({ kind: 'pass' });
    expect(await guardAlone(dial(second), telnyx.impl)).toEqual({
      kind: 'blocked',
      reason: 'unauthorized',
    });
    expect(telnyx.hungUp).toEqual([second]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: first });
    // The first call's own later event is still its own.
    expect(await guardAlone(dial(first), telnyx.impl)).toEqual({ kind: 'pass' });
  });
});

describe('call guard: calls it cannot trace to a workspace', () => {
  it('hangs up, through the edition, a call whose caller id is no workspace’s number', async () => {
    const ws = await workspace('guard-untraced');
    const stray = usNumber();
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+12025550123', from: stray }));
    const cloud = edition();
    const telnyx = telnyxHangups();
    expect(await consume(rawEventId, telnyx.impl, cloud.env)).toEqual({
      acked: [rawEventId],
      retried: [],
    });
    expect(cloud.ended).toEqual([id]);
    // Recorded in no workspace: logged and reported only.
    expect(telnyx.hungUp).toEqual([]);
    expect(await blockedAudits(ws.orgId)).toEqual([]);
    expect(await notificationsOf(ws.orgId)).toEqual([]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });
  });

  it('hangs up 911 from a caller id that is a SIP address, from the fast path', async () => {
    const id = callControlId();
    const cloud = edition();
    const tasks: Promise<unknown>[] = [];
    const rawEventId = await ingest(
      initiated({ id, to: '911', from: 'sip:gencredTEST123@sip.telnyx.com' }),
      { afterStore: emergencyFastPath(cloud.env, null, { waitUntil: (p) => tasks.push(p) }) },
    );
    await Promise.all(tasks);
    expect(cloud.ended).toEqual([id]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });
    // The queue then finds it done.
    await consume(rawEventId, telnyxHangups().impl, cloud.env);
    expect(cloud.ended).toEqual([id]);
  });

  it('hangs up a call that shows another workspace’s number from another connection', async () => {
    const victim = await workspace('guard-untraced-victim');
    const cloud = edition();
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: victim.number, connectionId: '555' }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl, cloud.env);
    expect(cloud.ended).toEqual([id]);
    // Never with the victim's key, never in the victim's workspace.
    expect(telnyx.hungUp).toEqual([]);
    expect(await blockedAudits(victim.orgId)).toEqual([]);
    expect(await notificationsOf(victim.orgId)).toEqual([]);
  });

  it('only logs a call on a connection no edition controls', async () => {
    const cloud = edition();
    const errors = vi.spyOn(logger, 'error');
    const rawEventId = await ingest(
      initiated({ id: callControlId(), to: '+12025550123', from: usNumber(), connectionId: '999' }),
    );
    await consume(rawEventId, telnyxHangups().impl, cloud.env);
    expect(cloud.ended).toEqual([]);
    expect(errors).toHaveBeenCalledWith('call_guard.no_workspace', expect.anything());
  });
});

describe('call guard: a connection the edition shares between workspaces', () => {
  /**
   * An edition whose connection CONNECTION_ID is shared by every test workspace (as KNOQRA Cloud's
   * platform connection is by every managed workspace) and which ends untraced calls on it.
   */
  function sharedEdition() {
    const ended: string[] = [];
    const extension: ApiExtension = {
      name: 'test-shared-connection',
      sharedConnection: async (_tx, _env, connectionId) => connectionId === CONNECTION_ID,
      untracedCallHangUp: (_env, call) =>
        call.connectionId === CONNECTION_ID ? async (id) => void ended.push(id) : null,
    };
    return { ended, env: withExtensions(env as unknown as Env, [extension]) };
  }

  it('never records a call that shows another workspace’s number in that workspace', async () => {
    const victim = await workspace('shared-victim');
    await workspace('shared-caller');
    const cloud = sharedEdition();
    const telnyx = telnyxHangups();
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+12025550123', from: victim.number }));
    expect(await consume(rawEventId, telnyx.impl, cloud.env)).toEqual({
      acked: [rawEventId],
      retried: [],
    });
    expect(await blockedAudits(victim.orgId)).toEqual([]);
    expect(await notificationsOf(victim.orgId)).toEqual([]);
    // Ended as untraced, with the edition's key, never with the victim's.
    expect(cloud.ended).toEqual([id]);
    expect(telnyx.hungUp).toEqual([]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });
  });

  it('never sends the emergency notice to the workspace whose number a 911 call shows', async () => {
    const victim = await workspace('shared-victim-911');
    const cloud = sharedEdition();
    const telnyx = telnyxHangups();
    const id = callControlId();
    const tasks: Promise<unknown>[] = [];
    const rawEventId = await ingest(initiated({ id, to: '911', from: victim.number }), {
      afterStore: emergencyFastPath(cloud.env, null, {
        waitUntil: (p) => tasks.push(p),
        fetch: telnyx.impl,
      }),
    });
    await Promise.all(tasks);
    expect(cloud.ended).toEqual([id]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });
    // The queue then finds it done.
    await consume(rawEventId, telnyx.impl, cloud.env);
    expect(cloud.ended).toEqual([id]);
    expect(telnyx.hungUp).toEqual([]);
    expect(await blockedAudits(victim.orgId)).toEqual([]);
    expect(await notificationsOf(victim.orgId)).toEqual([]);
  });

  it('never records a call with one workspace’s client state and another’s number', async () => {
    const caller = await workspace('shared-claim-caller');
    const victim = await workspace('shared-claim-victim');
    const authorized = await authorizedCall(caller, '+12025550123');
    const cloud = sharedEdition();
    const telnyx = telnyxHangups();
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({
        id,
        to: '+12025550123',
        from: victim.number,
        clientState: authorized.clientState,
      }),
    );
    await consume(rawEventId, telnyx.impl, cloud.env);
    expect(cloud.ended).toEqual([id]);
    expect(telnyx.hungUp).toEqual([]);
    expect(await blockedAudits(victim.orgId)).toEqual([]);
    expect(await blockedAudits(caller.orgId)).toEqual([]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: null, state: 'queued' });
  });

  it('still admits the call its client state authorizes', async () => {
    const ws = await workspace('shared-claim-own');
    const authorized = await authorizedCall(ws, '+12025550123');
    const cloud = sharedEdition();
    const telnyx = telnyxHangups();
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: ws.number, clientState: authorized.clientState }),
    );
    await consume(rawEventId, telnyx.impl, cloud.env);
    expect(cloud.ended).toEqual([]);
    expect(telnyx.hungUp).toEqual([]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: id });
  });

  it('ends a shared call no edition can end with the shown workspace’s key, recording nothing', async () => {
    // The edition's account was switched off: it still knows the connection is shared, but has
    // no key to end calls on it.
    const victim = await workspace('shared-victim-off');
    const extension: ApiExtension = {
      name: 'test-shared-off',
      sharedConnection: async (_tx, _env, connectionId) => connectionId === CONNECTION_ID,
    };
    const offEnv = withExtensions(env as unknown as Env, [extension]);
    const telnyx = telnyxHangups();
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+12025550123', from: victim.number }));
    await consume(rawEventId, telnyx.impl, offEnv);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await blockedAudits(victim.orgId)).toEqual([]);
    expect(await notificationsOf(victim.orgId)).toEqual([]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });
  });

  it('still records a block on a per-connection URL, whose key names the workspace', async () => {
    const ws = await workspace('shared-connector-url');
    const cloud = sharedEdition();
    const telnyx = telnyxHangups();
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+12025550123', from: ws.number }), {
      organizationId: ws.orgId,
    });
    await consume(rawEventId, telnyx.impl, cloud.env);
    expect(telnyx.hungUp).toEqual([id]);
    expect(cloud.ended).toEqual([]);
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);
  });
});

describe('call guard: the caller id', () => {
  it('hangs up a call that shows another workspace’s number with a valid client state', async () => {
    const caller = await workspace('guard-callerid');
    const other = await workspace('guard-callerid-other');
    const authorized = await authorizedCall(caller, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({
        id,
        to: '+12025550123',
        from: other.number,
        clientState: authorized.clientState,
      }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    // The authorization stays unused, for the real call.
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: null, state: 'queued' });
  });

  it('hangs up a call whose caller id looks like a number but is none', async () => {
    const ws = await workspace('guard-callerid-bad');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: '0123', clientState: authorized.clientState }),
    );
    // No workspace has that caller id, so only the edition can end it.
    const cloud = edition();
    await consume(rawEventId, telnyxHangups().impl, cloud.env);
    expect(cloud.ended).toEqual([id]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: null });
  });

  it('admits the workspace’s own number, however Telnyx writes it', async () => {
    const ws = await workspace('guard-callerid-own');
    for (const from of [ws.number, ws.number.slice(1), `sip:${ws.number}@sip.telnyx.com`]) {
      const authorized = await authorizedCall(ws, '+12025550123');
      const id = callControlId();
      const rawEventId = await ingest(
        initiated({ id, to: '+12025550123', from, clientState: authorized.clientState }),
      );
      const telnyx = telnyxHangups();
      await consume(rawEventId, telnyx.impl);
      expect(telnyx.hungUp).toEqual([]);
      expect(await callRow(authorized.id)).toMatchObject({ providerCallId: id });
    }
  });

  it('admits a caller id that is a SIP user name, which shows no number', async () => {
    const ws = await workspace('guard-callerid-sip');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({
        id,
        to: '+12025550123',
        from: 'sip:gencredTEST123@sip.telnyx.com',
        clientState: authorized.clientState,
      }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: id });
  });
});

describe('call guard: the destination', () => {
  it('hangs up a call to a longer number that merely ends with the authorized one', async () => {
    const ws = await workspace('guard-suffix');
    const authorized = await authorizedCall(ws, '+12025550178');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({
        id,
        to: '+88212025550178',
        from: ws.number,
        clientState: authorized.clientState,
      }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: null });
  });
});

describe('call guard: an authorization that is no longer waiting for its dial', () => {
  const dialOn = async (ws: Workspace, clientState: string) => {
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: ws.number, clientState }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    return { id, hungUp: telnyx.hungUp };
  };

  it('hangs up a call with the client state of a call canceled before it dialed', async () => {
    const ws = await workspace('guard-canceled');
    const canceled = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      state: 'canceled',
      endedAt: new Date(),
      hangupCause: 'canceled',
      costMicros: 0,
    });
    const dialed = await dialOn(ws, canceled.clientState);
    expect(dialed.hungUp).toEqual([dialed.id]);
    expect(await callRow(canceled.id)).toMatchObject({ providerCallId: null, state: 'canceled' });
    // The workspace's own call (the app canceled it before Telnyx reported it): ended quietly,
    // never recorded as a call from outside KNOQRA.
    expect(await blockedAudits(ws.orgId)).toEqual([]);
    expect(await notificationsOf(ws.orgId)).toEqual([]);
  });

  it('hangs up, quietly, a canceled call that a later event of it bound first', async () => {
    const ws = await workspace('guard-canceled-bound');
    const id = callControlId();
    const canceled = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      state: 'canceled',
      endedAt: new Date(),
      hangupCause: 'canceled',
      costMicros: 0,
      providerCallId: id,
    });
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: ws.number, clientState: canceled.clientState }),
    );
    const telnyx = telnyxHangups();
    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([id]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'processed' });
    expect(await blockedAudits(ws.orgId)).toEqual([]);
  });

  it('hangs up a call with the client state of a call the sweep ended', async () => {
    const ws = await workspace('guard-swept');
    const swept = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      state: 'failed',
      endedAt: new Date(),
      hangupCause: 'failed',
    });
    const dialed = await dialOn(ws, swept.clientState);
    expect(dialed.hungUp).toEqual([dialed.id]);
  });

  it('hangs up a call with an authorization older than ten minutes', async () => {
    const ws = await workspace('guard-old');
    const old = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      createdAt: new Date(Date.now() - 11 * 60 * 1000),
    });
    const dialed = await dialOn(ws, old.clientState);
    expect(dialed.hungUp).toEqual([dialed.id]);
  });
});

describe('canceling a call Telnyx already started', () => {
  const cancelVia = (
    ws: Workspace,
    callId: string,
    fetchImpl: typeof fetch,
    afterLegCheck?: () => Promise<void>,
  ) => cancelThroughRoutes(ws.cookie, callId, { fetch: fetchImpl, afterLegCheck });

  /** Telnyx's call.answered for the call `initiated(spec)` starts, with its own event id. */
  const answeredEvent = (spec: Initiated): string => {
    const body = JSON.parse(initiated(spec)) as { data: { event_type: string } };
    body.data.event_type = 'call.answered';
    return JSON.stringify(body);
  };

  /** Logged once when the cancel's locked read finds a leg bound since its first read. */
  const RETRY = 'calls.cancel.leg_bound_meanwhile';
  const retriesOf = (info: { mock: { calls: unknown[][] } }) =>
    info.mock.calls.filter(([message]) => message === RETRY);

  /** Holds the call's first minutes on the wallet (the starter credit pays), as POST /calls does. */
  const holdFor = (ws: Workspace, callId: string) =>
    withAppDb((db) =>
      withTenant(db, ws.orgId, async (tx) => {
        await ensureWallet(tx, ws.orgId, { starterCredit: true });
        const held = await reserve(tx, {
          orgId: ws.orgId,
          amountMicros: 100_000,
          idempotencyKey: `test-hold-${callId}`,
          refType: 'call',
          refId: callId,
          actorUserId: ws.userId,
        });
        if (!('entry' in held)) throw new Error('the test hold was refused');
        await tx.update(call).set({ reservationId: held.entry.id }).where(eq(call.id, callId));
        return held.entry.id;
      }),
    );

  it('ends the ringing leg at Telnyx before it cancels the call', async () => {
    // Otherwise the person called could answer a call that no event bills or meters any more.
    const ws = await workspace('cancel-bound');
    const id = callControlId();
    const started = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      state: 'initiating',
      providerCallId: id,
    });
    const telnyx = telnyxHangups();
    const response = await cancelVia(ws, started.id, telnyx.impl);
    expect(response.status).toBe(200);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await callRow(started.id)).toMatchObject({ state: 'canceled', costMicros: 0 });
  });

  it('leaves the call to its own events when Telnyx will not end the leg', async () => {
    const ws = await workspace('cancel-refused');
    const id = callControlId();
    const started = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      state: 'initiating',
      providerCallId: id,
    });
    const telnyx = telnyxHangups({ status: 401 });
    const response = await cancelVia(ws, started.id, telnyx.impl);
    expect(response.status).toBe(409);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await callRow(started.id)).toMatchObject({ state: 'initiating', providerCallId: id });
  });

  it('leaves a started call whose leg already ended to its own hangup event', async () => {
    // Its hangup event bills it; canceling here would zero a call that may have been answered.
    const ws = await workspace('cancel-ended');
    const id = callControlId();
    const started = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      state: 'initiating',
      providerCallId: id,
    });
    const telnyx = telnyxHangups({ status: 422, code: '90018' });
    const response = await cancelVia(ws, started.id, telnyx.impl);
    expect(response.status).toBe(409);
    expect(await callRow(started.id)).toMatchObject({ state: 'initiating', providerCallId: id });
  });

  it('cancels a call Telnyx never started without asking Telnyx anything', async () => {
    const ws = await workspace('cancel-unbound');
    const authorized = await authorizedCall(ws, '+12025550123');
    const telnyx = telnyxHangups();
    const response = await cancelVia(ws, authorized.id, telnyx.impl);
    expect(response.status).toBe(200);
    expect(telnyx.hungUp).toEqual([]);
    expect(telnyx.other).toEqual([]);
    expect(await callRow(authorized.id)).toMatchObject({ state: 'canceled' });
  });

  it('ends a leg the start event bound after the cancel read the call, then cancels it', async () => {
    // The queued call.initiated lands between the cancel's read and its locked read. Refused, the
    // call kept ringing whenever the browser's own hang-up had failed.
    const ws = await workspace('cancel-bound-meanwhile');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const started = await ingest(
      initiated({ id, to: '+12025550123', from: ws.number, clientState: authorized.clientState }),
    );
    const telnyx = telnyxHangups();
    const info = vi.spyOn(logger, 'info');
    let meanwhile: Awaited<ReturnType<typeof callRow>>;
    const response = await cancelVia(ws, authorized.id, telnyx.impl, async () => {
      await consume(started, telnyx.impl);
      meanwhile = await callRow(authorized.id);
    });
    expect(meanwhile).toMatchObject({ state: 'initiating', providerCallId: id });
    expect(response.status).toBe(200);
    // The leg was ended by the retry, not by a first read that already saw it.
    expect(retriesOf(info)).toEqual([[RETRY, { orgId: ws.orgId, callId: authorized.id }]]);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await callRow(authorized.id)).toMatchObject({
      state: 'canceled',
      providerCallId: id,
      costMicros: 0,
    });
  });

  it.each([
    { telnyx: 'will not end the leg', answer: { status: 401 } },
    { telnyx: 'says the leg already ended', answer: { status: 422, code: '90018' } },
  ])('refuses, changing nothing, when Telnyx $telnyx on the retry', async ({ answer }) => {
    // As when the first hang-up is refused: the call's own events settle it.
    const ws = await workspace('cancel-bound-refused');
    const authorized = await authorizedCall(ws, '+12025550123');
    const reservationId = await holdFor(ws, authorized.id);
    const id = callControlId();
    const started = await ingest(
      initiated({ id, to: '+12025550123', from: ws.number, clientState: authorized.clientState }),
    );
    const telnyx = telnyxHangups(answer);
    const info = vi.spyOn(logger, 'info');
    const response = await cancelVia(ws, authorized.id, telnyx.impl, async () => {
      await consume(started, telnyx.impl);
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: unknown }).error).toEqual({
      code: 'invalid_state',
      message: 'This call is already on the line. Hang it up instead.',
    });
    expect(retriesOf(info)).toHaveLength(1);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await callRow(authorized.id)).toMatchObject({
      state: 'initiating',
      providerCallId: id,
      endedAt: null,
      reservationId,
    });
    // Only the start event's row: no app:cancel.
    const events = await withAdminDb((db) =>
      db.select().from(callEvent).where(eq(callEvent.callId, authorized.id)),
    );
    expect(events.map((e) => e.rawEventId)).toEqual([started]);
    // The hold stays open: no release, no capture.
    const entries = await withAdminDb((db) =>
      db.select().from(ledgerEntry).where(eq(ledgerEntry.organizationId, ws.orgId)),
    );
    expect(entries.map((e) => e.kind).sort()).toEqual(['credit', 'reserve']);
    const allowed = await withAdminDb((db) =>
      db
        .select()
        .from(auditEvent)
        .where(
          and(
            eq(auditEvent.organizationId, ws.orgId),
            eq(auditEvent.action, 'call.cancel'),
            eq(auditEvent.outcome, 'allowed'),
          ),
        ),
    );
    expect(allowed).toEqual([]);
  });

  it('still refuses a call answered after the cancel read it, and leaves its leg alone', async () => {
    const ws = await workspace('cancel-answered-meanwhile');
    const authorized = await authorizedCall(ws, '+12025550123');
    const spec = {
      id: callControlId(),
      to: '+12025550123',
      from: ws.number,
      clientState: authorized.clientState,
    };
    const started = await ingest(initiated(spec));
    const answered = await ingest(answeredEvent(spec));
    const telnyx = telnyxHangups();
    const response = await cancelVia(ws, authorized.id, telnyx.impl, async () => {
      await consume(started, telnyx.impl);
      await consume(answered, telnyx.impl);
    });
    expect(response.status).toBe(409);
    expect(telnyx.hungUp).toEqual([]);
    expect(await callRow(authorized.id)).toMatchObject({
      state: 'connected',
      providerCallId: spec.id,
    });
  });
});

describe('call guard: a hang-up the workspace key cannot do', () => {
  it('ends the call with the edition’s own key when Telnyx refuses the workspace’s', async () => {
    // A workspace whose key cannot end this call: on its own account while the call is on the
    // platform's connection, or with a key rotated since it was sealed.
    const ws = await workspace('guard-refused-key');
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+12025550123', from: ws.number }));
    const telnyx = telnyxHangups({ status: 401 });
    const cloud = edition();
    expect(await consume(rawEventId, telnyx.impl, cloud.env)).toEqual({
      acked: [rawEventId],
      retried: [],
    });
    expect(telnyx.hungUp).toEqual([id]);
    expect(cloud.ended).toEqual([id]);
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);
  });

  it('reports the refusal when nothing else can end it', async () => {
    const ws = await workspace('guard-refused-only');
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '+12025550123', from: ws.number }));
    const telnyx = telnyxHangups({ status: 401 });
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await blockedAudits(ws.orgId)).toEqual([]);
  });
});

describe('call guard: no caller id', () => {
  it('hangs up a call that shows no caller id at all, even with its client state', async () => {
    // The Desk and the app always show the workspace's number: the API authorized no such call.
    const ws = await workspace('guard-no-caller-id');
    const authorized = await authorizedCall(ws, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: '', clientState: authorized.clientState }),
    );
    // No caller id names no workspace: in KNOQRA Cloud the edition ends it on its connection.
    const cloud = edition();
    await consume(rawEventId, telnyxHangups().impl, cloud.env);
    expect(cloud.ended).toEqual([id]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: null });
  });
});

describe('call guard: a caller id outside North America', () => {
  it('lets the call through when Telnyx writes the authorized number without its +', async () => {
    const ws = await workspace('guard-uk-caller');
    const authorized = await authorizedCall(ws, '+12025550123', crypto.randomUUID(), {
      fromE164: '+447700900123',
    });
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({
        id,
        to: '+12025550123',
        from: '447700900123',
        clientState: authorized.clientState,
      }),
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: id });
  });
});

describe('call guard: a per-connection webhook URL', () => {
  it('hangs up a call that carries another workspace’s client state', async () => {
    const own = await workspace('guard-connector-own');
    const other = await workspace('guard-connector-other');
    const authorized = await authorizedCall(other, '+12025550123');
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: own.number, clientState: authorized.clientState }),
      { organizationId: own.orgId },
    );
    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await callRow(authorized.id)).toMatchObject({ providerCallId: null });
  });
});

describe('call guard: when the hang-up fails', () => {
  it('retries a failed hang-up, logs it, and records the block once it succeeds', async () => {
    const ws = await workspace('guard-retry');
    const id = callControlId();
    const rawEventId = await ingest(initiated({ id, to: '911', from: ws.number }));
    const telnyx = telnyxHangups({ status: 503 }, { status: 200 });
    const errors = vi.spyOn(logger, 'error');

    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [], retried: [rawEventId] });
    expect(errors).toHaveBeenCalledWith(
      'queue.process_failed',
      expect.objectContaining({ rawEventId }),
    );
    expect(await blockedAudits(ws.orgId)).toEqual([]);
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'pending', attempts: 1 });

    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(telnyx.hungUp).toEqual([id, id]);
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);
  });

  it('records a call that had already ended when the hang-up reached Telnyx', async () => {
    const ws = await workspace('guard-ended');
    const rawEventId = await ingest(initiated({ id: callControlId(), to: '911', from: ws.number }));
    const telnyx = telnyxHangups({ status: 422, code: '90018' });
    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect((await blockedAudits(ws.orgId))[0]?.metadata).toMatchObject({ hangup: 'already_ended' });
  });

  it('logs a permanent refusal and stops retrying it', async () => {
    const ws = await workspace('guard-refused');
    const rawEventId = await ingest(initiated({ id: callControlId(), to: '911', from: ws.number }));
    const telnyx = telnyxHangups({ status: 403 });
    const errors = vi.spyOn(logger, 'error');
    expect(await consume(rawEventId, telnyx.impl)).toEqual({ acked: [rawEventId], retried: [] });
    expect(errors).toHaveBeenCalledWith(
      'call_guard.hangup_refused',
      expect.objectContaining({ status: 403 }),
    );
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'ignored' });
    expect(await blockedAudits(ws.orgId)).toEqual([]);
  });

  it('never throws from the fast path: a failure there is left to the queue', async () => {
    const ws = await workspace('guard-fast-fail');
    const id = callControlId();
    const failing = telnyxHangups({ status: 503 });
    const tasks: Promise<unknown>[] = [];
    const rawEventId = await ingest(initiated({ id, to: '911', from: ws.number }), {
      afterStore: emergencyFastPath(env as unknown as Env, null, {
        waitUntil: (p) => tasks.push(p),
        fetch: failing.impl,
      }),
    });
    await expect(Promise.all(tasks)).resolves.toBeDefined();
    expect(await rawRow(rawEventId)).toMatchObject({ status: 'pending' });

    const telnyx = telnyxHangups();
    await consume(rawEventId, telnyx.impl);
    expect(telnyx.hungUp).toEqual([id]);
    expect(await blockedAudits(ws.orgId)).toHaveLength(1);
  });
});

describe('sameDestination', () => {
  it.each([
    ['+12025550123', '+12025550123', true],
    ['+12025550123', '12025550123', true],
    ['+12025550123', '2025550123', true],
    ['+12025550123', '+1 (202) 555-0123', true],
    ['+12025550123', 'sip:+12025550123@sip.telnyx.com', true],
    ['+12025550123', 'sip:12025550123@sip.telnyx.com;user=phone', true],
    ['+12025550123', 'tel:+12025550123', true],
    ['+442079460958', '442079460958', true],
    ['+12025550123', '+12025550124', false],
    ['+12025550123', '0123', false],
    ['+12025550123', '', false],
    // A longer number that merely ends with the authorized one is another destination.
    ['+12025550178', '+88212025550178', false],
    ['+12025550178', '88212025550178', false],
    ['+12025550123', '+4412025550123', false],
    // A SIP address on a host that is not Telnyx's is not the authorized number either.
    ['+12025550123', 'sip:+12025550123@sip.example.com', false],
    ['+12025550123', 'sip:alice@sip.telnyx.com', false],
  ])('%j and %j: %j', (a, b, same) => {
    expect(sameDestination(a, b)).toBe(same);
  });
});

describe('presentedCallerId', () => {
  it.each([
    ['+12025550123', { kind: 'number', e164: '+12025550123' }],
    ['12025550123', { kind: 'number', e164: '+12025550123' }],
    ['sip:+12025550123@sip.telnyx.com', { kind: 'number', e164: '+12025550123' }],
    ['"Sales" <sip:%2B12025550123@sip.telnyx.com>', { kind: 'number', e164: '+12025550123' }],
    ['+12025550123;ext=1', { kind: 'number', e164: '+12025550123' }],
    ['442079460958', { kind: 'number', e164: '+442079460958' }],
    ['0123', { kind: 'unreadable' }],
    ['sip:gencredTEST123@sip.telnyx.com', { kind: 'none' }],
    ['anonymous', { kind: 'none' }],
    [null, { kind: 'none' }],
  ])('%j: %j', (from, presented) => {
    expect(presentedCallerId(from)).toEqual(presented);
  });
});

describe('the owner list', () => {
  it('notifies every owner of the workspace', async () => {
    const ws = await workspace('guard-owners');
    const owners = await withAdminDb((db) =>
      db.select().from(member).where(eq(member.organizationId, ws.orgId)),
    );
    const rawEventId = await ingest(initiated({ id: callControlId(), to: '988', from: ws.number }));
    await consume(rawEventId, telnyxHangups().impl);
    const notes = await notificationsOf(ws.orgId);
    expect(notes.map((n) => n.userId).sort()).toEqual(owners.map((o) => o.userId).sort());
    expect(notes[0]?.title).toBe("A call to 988 was blocked: KNOQRA can't place emergency calls.");
  });
});
