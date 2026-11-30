import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { auditEvent, call, callRoute, providerCredential, providerNumberRoute } from '@knoqra/db';
import { TelnyxWebhookAdapter } from '@knoqra/providers';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';
import { handleProviderEvents } from '../src/queue/consumer';
import { ingestWebhook } from '../src/routes/webhooks';
import {
  get,
  saveTelnyxCredential,
  seedSyncedNumber,
  signUp,
  uniqueEmail,
  withAdminDb,
} from './helpers';

/*
 * A Telnyx connection id is saved only when the API key it comes with holds that connection on
 * its own Telnyx account, as Telnyx itself answers for that key. The call guard bills a call on a
 * workspace's stored connection to that workspace (events/call-guard.ts), so a typed id that
 * names another account's connection, such as the shared one the platform's browser logins use,
 * must never be stored. Telnyx is a fetch stand-in here (no network in tests).
 */

afterEach(() => vi.unstubAllGlobals());

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };

/** The connection saveTelnyxCredential stores: here, the shared connection of another account. */
const SHARED_CONNECTION_ID = '1234567890';

const randomDigits = (n: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => String(b % 10)).join('');
const usNumber = () => `+1202555${randomDigits(4)}`;
const callControlId = () => `v3:${crypto.randomUUID()}`;
/** A test-only Telnyx API key, unique per test. Never a real key. */
const testKey = () => `KEY0TESTONLY${randomDigits(16)}`;

const liveEnv = { ...(env as unknown as Env), PROVIDER: 'connectors' } as Env;

/**
 * Telnyx's `GET /v2/credential_connections/:id` stand-in: each known key holds its listed
 * connections. An unknown key gets 401, a connection on another account 404, and `down` answers
 * 503 to everything. Records every request with the key it carried.
 */
function telnyxAccounts(accounts: Record<string, string[]>, opts: { down?: boolean } = {}) {
  const requests: { path: string; key: string | null }[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const key = headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
    requests.push({ path: url.pathname, key });
    const match = /^\/v2\/credential_connections\/([^/]+)$/.exec(url.pathname);
    if (!match || (init?.method ?? 'GET') !== 'GET') {
      throw new Error(`unexpected Telnyx request ${url.pathname}`);
    }
    if (opts.down) return Response.json({ errors: [{ code: '10007' }] }, { status: 503 });
    const held = key === null ? undefined : accounts[key];
    if (held === undefined) return Response.json({ errors: [{ code: '10009' }] }, { status: 401 });
    const id = decodeURIComponent(match[1] as string);
    if (!held.includes(id)) return Response.json({ errors: [{ code: '10005' }] }, { status: 404 });
    return Response.json({
      data: { id, record_type: 'credential_connection', active: true, connection_name: 'desk' },
    });
  }) as typeof fetch;
  return { impl, requests };
}

async function newOwner(label: string): Promise<{ cookie: string; orgId: string; userId: string }> {
  const cookie = await signUp(uniqueEmail(label));
  const me = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
    user: { id: string };
  }>;
  const orgId = me.data?.organization.id;
  const userId = me.data?.user.id;
  if (!orgId || !userId) throw new Error('no active organization');
  return { cookie, orgId, userId };
}

async function put(path: string, cookie: string, body: unknown, over: Partial<Env> = {}) {
  const ctx = createExecutionContext();
  const response = await app.request(
    `https://api.example.test${path}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    },
    { ...liveEnv, ...over } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const connectionOf = async (orgId: string) =>
  (
    await withAdminDb((db) =>
      db.select().from(providerCredential).where(eq(providerCredential.organizationId, orgId)),
    )
  )[0];

const updateAudits = (orgId: string) =>
  withAdminDb((db) =>
    db
      .select()
      .from(auditEvent)
      .where(
        and(eq(auditEvent.organizationId, orgId), eq(auditEvent.action, 'voice.connection.update')),
      ),
  );

describe('saving a Telnyx connection checks it against the key’s account', () => {
  it('refuses a connection id that is not on the key’s Telnyx account, and stores nothing', async () => {
    const { cookie, orgId } = await newOwner('own-conn-other');
    const key = testKey();
    const telnyx = telnyxAccounts({ [key]: ['5550001111'] });
    vi.stubGlobal('fetch', telnyx.impl);

    const r = await put('/api/v1/connectors/telnyx', cookie, {
      apiKey: key,
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: usNumber(),
    });
    expect(r.status, await r.clone().text()).toBe(422);
    expect(((await r.json()) as Envelope<unknown>).error?.code).toBe('validation_error');
    expect(telnyx.requests).toEqual([
      { path: `/v2/credential_connections/${SHARED_CONNECTION_ID}`, key },
    ]);
    expect(await connectionOf(orgId)).toBeUndefined();
    const audits = await updateAudits(orgId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      outcome: 'denied',
      metadata: { reason: 'connection_not_owned', provider: 'telnyx' },
    });
    expect(JSON.stringify(audits[0]?.metadata)).not.toContain(key);
  });

  it('refuses the same connection id on the older voice connection route', async () => {
    const { cookie, orgId } = await newOwner('own-conn-voice');
    const key = testKey();
    vi.stubGlobal('fetch', telnyxAccounts({ [key]: ['5550001111'] }).impl);

    const r = await put('/api/v1/voice/connection', cookie, {
      apiKey: key,
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: usNumber(),
    });
    expect(r.status, await r.clone().text()).toBe(422);
    expect(((await r.json()) as Envelope<unknown>).error?.code).toBe('validation_error');
    expect(await connectionOf(orgId)).toBeUndefined();
  });

  it('refuses a key Telnyx does not accept', async () => {
    const { cookie, orgId } = await newOwner('own-conn-badkey');
    vi.stubGlobal('fetch', telnyxAccounts({}).impl);

    const r = await put('/api/v1/connectors/telnyx', cookie, {
      apiKey: testKey(),
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: usNumber(),
    });
    expect(r.status, await r.clone().text()).toBe(422);
    expect(((await r.json()) as Envelope<unknown>).error?.code).toBe('provider_auth');
    expect(await connectionOf(orgId)).toBeUndefined();
    expect((await updateAudits(orgId))[0]?.metadata).toMatchObject({ reason: 'provider_auth' });
  });

  it('saves nothing while Telnyx cannot answer the check', async () => {
    const { cookie, orgId } = await newOwner('own-conn-down');
    vi.stubGlobal('fetch', telnyxAccounts({}, { down: true }).impl);

    const r = await put('/api/v1/connectors/telnyx', cookie, {
      apiKey: testKey(),
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: usNumber(),
    });
    expect(r.status, await r.clone().text()).toBe(502);
    expect(((await r.json()) as Envelope<unknown>).error?.code).toBe('provider_unavailable');
    expect(await connectionOf(orgId)).toBeUndefined();
  });

  it('saves a connection the key holds, the shared one included when it is that account’s key', async () => {
    const { cookie, orgId } = await newOwner('own-conn-holder');
    const key = testKey();
    const telnyx = telnyxAccounts({ [key]: [SHARED_CONNECTION_ID] });
    vi.stubGlobal('fetch', telnyx.impl);
    const callerId = usNumber();

    const r = await put('/api/v1/connectors/telnyx', cookie, {
      apiKey: key,
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: callerId,
    });
    expect(r.status, await r.clone().text()).toBe(200);
    expect(telnyx.requests).toEqual([
      { path: `/v2/credential_connections/${SHARED_CONNECTION_ID}`, key },
    ]);
    expect(await connectionOf(orgId)).toMatchObject({
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: callerId,
    });
  });

  it('keeps the stored connection when a switch names a connection on another account', async () => {
    const { cookie, orgId } = await newOwner('own-conn-switch');
    const key = testKey();
    vi.stubGlobal('fetch', telnyxAccounts({ [key]: ['5550002222'] }).impl);
    const callerId = usNumber();
    const first = await put('/api/v1/connectors/telnyx', cookie, {
      apiKey: key,
      connectionId: '5550002222',
      callerIdE164: callerId,
    });
    expect(first.status, await first.clone().text()).toBe(200);

    const r = await put('/api/v1/connectors/telnyx', cookie, {
      apiKey: key,
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: usNumber(),
    });
    expect(r.status, await r.clone().text()).toBe(422);
    expect(await connectionOf(orgId)).toMatchObject({
      connectionId: '5550002222',
      callerIdE164: callerId,
    });
  });
});

/*
 * End to end: a workspace on its own account types another account's shared connection id and
 * another workspace's number as its caller id. A call placed with a browser login on that shared
 * connection, carrying this workspace's client state, must not be billed to it.
 */

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const signing = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
  'sign',
  'verify',
])) as { publicKey: CryptoKey; privateKey: CryptoKey };
const adapter = new TelnyxWebhookAdapter({
  publicKeyBase64: toBase64(
    new Uint8Array((await crypto.subtle.exportKey('raw', signing.publicKey)) as ArrayBuffer),
  ),
});

async function signedHeaders(body: Uint8Array): Promise<Headers> {
  const timestamp = Math.floor(Date.now() / 1000);
  const prefix = new TextEncoder().encode(`${timestamp}|`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix, 0);
  message.set(body, prefix.length);
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, signing.privateKey, message);
  return new Headers({
    'telnyx-signature-ed25519': toBase64(new Uint8Array(sig)),
    'telnyx-timestamp': String(timestamp),
  });
}

function initiated(spec: { id: string; to: string; from: string; clientState: string }): string {
  return JSON.stringify({
    data: {
      id: crypto.randomUUID(),
      event_type: 'call.initiated',
      occurred_at: new Date().toISOString(),
      record_type: 'event',
      payload: {
        call_control_id: spec.id,
        call_leg_id: `leg-${spec.id}`,
        call_session_id: `session-${spec.id}`,
        client_state: btoa(spec.clientState),
        connection_id: SHARED_CONNECTION_ID,
        direction: 'outgoing',
        from: spec.from,
        to: spec.to,
        state: 'parked',
        start_time: new Date().toISOString(),
      },
    },
  });
}

/** Stored and queued as the shared webhook URL stores it: no workspace. */
async function ingest(body: string): Promise<string> {
  const sent: string[] = [];
  const queueEnv = {
    ...(env as unknown as Env),
    PROVIDER_EVENTS: { send: async (m: { rawEventId: string }) => void sent.push(m.rawEventId) },
  } as unknown as Env;
  const bytes = new TextEncoder().encode(body);
  const result = await ingestWebhook(queueEnv, adapter, await signedHeaders(bytes), bytes, {});
  expect(result).toEqual({ status: 200, duplicate: false });
  const rawEventId = sent[0];
  if (!rawEventId) throw new Error('nothing queued');
  return rawEventId;
}

/** Telnyx's hang-up endpoint stand-in. */
function telnyxHangups() {
  const hungUp: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const match = /^\/v2\/calls\/([^/]+)\/actions\/hangup$/.exec(url.pathname);
    if (!match || init?.method !== 'POST') return new Response('{}', { status: 500 });
    hungUp.push(decodeURIComponent(match[1] as string));
    return Response.json({ data: { result: 'ok' } });
  }) as typeof fetch;
  return { impl, hungUp };
}

async function consume(rawEventId: string, fetchImpl: typeof fetch) {
  const acked: string[] = [];
  const batch = {
    queue: 'knoqra-provider-events',
    messages: [
      {
        id: rawEventId,
        timestamp: new Date(),
        attempts: 1,
        body: { rawEventId },
        ack: () => acked.push(rawEventId),
        retry: () => undefined,
      },
    ],
  } as unknown as MessageBatch<{ rawEventId: string }>;
  await handleProviderEvents(batch, env as unknown as Env, { fetch: fetchImpl });
  return acked;
}

describe('a typed shared connection id never claims a call', () => {
  it('refuses the typed id, so a call on the shared connection with its client state is ended', async () => {
    // A workspace on the shared connection (its account's own), with a number it owns.
    const shared = await newOwner('own-conn-shared');
    const sharedNumber = usNumber();
    await saveTelnyxCredential(shared.orgId, sharedNumber);
    await withAdminDb(async (db) => {
      await db.delete(providerNumberRoute).where(eq(providerNumberRoute.e164, sharedNumber));
      await db
        .insert(providerNumberRoute)
        .values({ provider: 'telnyx', e164: sharedNumber, organizationId: shared.orgId });
    });
    await seedSyncedNumber(shared.orgId, sharedNumber);

    // Another workspace types the shared connection id and that number, with a key of its own.
    const typed = await newOwner('own-conn-typed');
    const key = testKey();
    vi.stubGlobal('fetch', telnyxAccounts({ [key]: ['5550003333'] }).impl);
    const saved = await put('/api/v1/connectors/telnyx', typed.cookie, {
      apiKey: key,
      connectionId: SHARED_CONNECTION_ID,
      callerIdE164: sharedNumber,
    });
    vi.unstubAllGlobals();

    // An authorization of the typing workspace, as POST /calls would have left it.
    const callId = `cl_${crypto.randomUUID().replace(/-/g, '')}`;
    const clientState = crypto.randomUUID();
    await withAdminDb(async (db) => {
      await db.insert(call).values({
        id: callId,
        organizationId: typed.orgId,
        userId: typed.userId,
        direction: 'outbound',
        state: 'queued',
        fromE164: sharedNumber,
        toE164: '+12025550123',
        provider: 'telnyx',
        clientState,
        idempotencyKey: `idem_${callId}`,
      });
      await db
        .insert(callRoute)
        .values({ clientState, organizationId: typed.orgId, callId, provider: 'telnyx' });
    });

    // A browser login on the shared connection dials with that client state.
    const id = callControlId();
    const rawEventId = await ingest(
      initiated({ id, to: '+12025550123', from: sharedNumber, clientState }),
    );
    const telnyx = telnyxHangups();
    expect(await consume(rawEventId, telnyx.impl)).toEqual([rawEventId]);

    const [row] = await withAdminDb((db) => db.select().from(call).where(eq(call.id, callId)));
    const stored = await connectionOf(typed.orgId);
    expect({
      saveStatus: saved.status,
      storedConnectionId: stored?.connectionId ?? null,
      hungUp: telnyx.hungUp,
      boundTo: row?.providerCallId ?? null,
    }).toEqual({ saveStatus: 422, storedConnectionId: null, hungUp: [id], boundTo: null });
    expect(row?.state).toBe('queued');
  });
});
