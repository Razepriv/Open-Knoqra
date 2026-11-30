import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { auditEvent, call, ledgerEntry, withTenant } from '@knoqra/db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import type {
  CallGuardJson,
  OutboundCallCheck,
  OutboundCallGuard,
} from '../src/lib/outbound-call-guard';
import { api, get, post, signUp, uniqueEmail, withAppDb } from './helpers';

/*
 * The core's outbound call guard slot (ApiExtension.outboundCallGuard) with a stand-in guard: what
 * a refusal does to POST /calls (nothing held, nothing kept, the lock free, audited), and that an
 * allow's record runs inside the transaction that inserts the call. With no guard, nothing changes.
 */

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };
type User = { cookie: string; orgId: string; userId: string };
type App = ReturnType<typeof createApp>;

const PHONE = '+12025550123';

const REFUSAL: CallGuardJson = {
  code: 'outside_calling_window',
  message: 'It is 8:05 p.m. for this person.',
  recipientLocalTime: '8:05 p.m.',
  recipientTimeZone: 'America/New_York',
  windowStart: '8:00 a.m.',
  windowEnd: '8:00 p.m.',
  retryAt: '2026-11-21T13:00:00.000Z',
  attestations: [],
};

let seq = 0;
const idem = () => `guard-hook-${Date.now()}-${++seq}`;

async function newUser(label: string): Promise<User> {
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

async function contactWith(u: User, status: 'granted' | 'do_not_contact'): Promise<string> {
  const created = (await (
    await post('/api/v1/contacts', u.cookie, { displayName: 'Ada Caller', phone: PHONE })
  ).json()) as Envelope<{ id: string }>;
  const id = created.data?.id;
  if (!id) throw new Error('contact not created');
  const r = await api(`/api/v1/contacts/${id}/permissions/manual_call`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: u.cookie },
    body: JSON.stringify({ status }),
  });
  expect(r.status).toBe(200);
  return id;
}

const appWith = (guard?: OutboundCallGuard): App =>
  createApp(guard ? [{ name: 'test-guard', outboundCallGuard: guard }] : []);

async function send(app: App, u: User, method: 'GET' | 'POST', path: string, body?: unknown) {
  const ctx = createExecutionContext();
  const res = await app.request(
    path,
    {
      method,
      headers: { cookie: u.cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env as unknown as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: (await res.json()) as Envelope<Record<string, unknown>> };
}

const lockHolder = (userId: string) =>
  env.USER_CALL_LOCK.get(env.USER_CALL_LOCK.idFromName(userId)).current();
const callsOf = (orgId: string) =>
  withAppDb((db) => withTenant(db, orgId, (tx) => tx.select().from(call)));
const reservesOf = async (orgId: string) =>
  (await withAppDb((db) => withTenant(db, orgId, (tx) => tx.select().from(ledgerEntry)))).filter(
    (entry) => entry.kind === 'reserve',
  );
const callAudits = (orgId: string, outcome: 'allowed' | 'denied') =>
  withAppDb((db) =>
    withTenant(db, orgId, (tx) =>
      tx
        .select()
        .from(auditEvent)
        .where(and(eq(auditEvent.action, 'call.create'), eq(auditEvent.outcome, outcome))),
    ),
  );
const callIdOf = (r: { body: Envelope<Record<string, unknown>> }) =>
  ((r.body.data?.call ?? { id: '' }) as { id: string }).id;

describe('POST /api/v1/calls and the outbound call guard', () => {
  it('places calls as before with no guard installed', async () => {
    const u = await newUser('guard-none');
    const contactId = await contactWith(u, 'granted');
    const r = await send(appWith(), u, 'POST', '/api/v1/calls', {
      contactId,
      idempotencyKey: idem(),
    });
    expect(r.status).toBe(201);
  });

  it('answers a refusal with 422, its code and details, holding and keeping nothing', async () => {
    const u = await newUser('guard-refuse');
    const contactId = await contactWith(u, 'granted');
    const refuse: OutboundCallGuard = async () => ({ kind: 'refuse', guard: REFUSAL });
    const r = await send(appWith(refuse), u, 'POST', '/api/v1/calls', {
      contactId,
      idempotencyKey: idem(),
    });
    expect(r.status).toBe(422);
    expect(r.body).toEqual({
      data: { guard: REFUSAL },
      error: { code: 'outside_calling_window', message: REFUSAL.message },
    });
    expect(await callsOf(u.orgId)).toHaveLength(0);
    expect(await reservesOf(u.orgId)).toHaveLength(0);
    expect(await lockHolder(u.userId)).toBeNull();
    expect((await callAudits(u.orgId, 'denied')).map((a) => a.metadata)).toEqual([
      { reason: 'outside_calling_window' },
    ]);
  });

  it('passes the target, consent and reason, and records inside the insert transaction', async () => {
    const u = await newUser('guard-record');
    const checks: OutboundCallCheck[] = [];
    const seen: { callId: string; rows: number }[] = [];
    const guard: OutboundCallGuard = async (_tx, _env, check) => {
      checks.push(check);
      return {
        kind: 'allow',
        record: async (tx, callId) => {
          const rows = await tx.select().from(call).where(eq(call.id, callId));
          seen.push({ callId, rows: rows.length });
        },
      };
    };
    const r = await send(appWith(guard), u, 'POST', '/api/v1/calls', {
      to: PHONE,
      reviewConfirmed: true,
      attestation: 'business_line',
      idempotencyKey: idem(),
    });
    expect(r.status).toBe(201);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({
      mode: 'authorize',
      toE164: PHONE,
      contact: null,
      consent: { outcome: 'needs_review', reason: 'unknown_manual_call' },
      attestation: 'business_line',
      tenant: { orgId: u.orgId, userId: u.userId },
    });
    expect(seen).toEqual([{ callId: callIdOf(r), rows: 1 }]);
    const [allowed] = await callAudits(u.orgId, 'allowed');
    expect(allowed?.metadata).toMatchObject({ attestation: 'business_line' });
  });

  it('rolls the call back and frees the lock when a record fails', async () => {
    const u = await newUser('guard-record-fails');
    const contactId = await contactWith(u, 'granted');
    const guard: OutboundCallGuard = async () => ({
      kind: 'allow',
      record: async () => {
        throw new Error('evidence store unavailable');
      },
    });
    const r = await send(appWith(guard), u, 'POST', '/api/v1/calls', {
      contactId,
      idempotencyKey: idem(),
    });
    expect(r.status).toBe(500);
    expect(await callsOf(u.orgId)).toHaveLength(0);
    expect(await reservesOf(u.orgId)).toHaveLength(0);
    expect(await lockHolder(u.userId)).toBeNull();
  });

  it('replays an authorized call without asking the guard again', async () => {
    const u = await newUser('guard-replay');
    const contactId = await contactWith(u, 'granted');
    const key = idem();
    const first = await send(appWith(), u, 'POST', '/api/v1/calls', {
      contactId,
      idempotencyKey: key,
    });
    expect(first.status).toBe(201);
    const refuse: OutboundCallGuard = async () => ({ kind: 'refuse', guard: REFUSAL });
    const again = await send(appWith(refuse), u, 'POST', '/api/v1/calls', {
      contactId,
      idempotencyKey: key,
    });
    expect(again.status).toBe(200);
    expect(callIdOf(again)).toBe(callIdOf(first));
  });

  it('refuses a reason it does not know with 400', async () => {
    const u = await newUser('guard-bad-reason');
    const r = await send(appWith(), u, 'POST', '/api/v1/calls', {
      to: PHONE,
      reviewConfirmed: true,
      attestation: 'trust_me',
      idempotencyKey: idem(),
    });
    expect(r.status).toBe(400);
    expect(r.body.error?.code).toBe('validation_error');
  });
});

describe('GET /api/v1/calls/preflight and the outbound call guard', () => {
  const preflightTo = (app: App, u: User) =>
    send(app, u, 'GET', `/api/v1/calls/preflight?to=${encodeURIComponent(PHONE)}`);

  it('shows no guard when none is installed', async () => {
    const u = await newUser('guard-preflight-none');
    const r = await preflightTo(appWith(), u);
    expect(r.status).toBe(200);
    expect(r.body.data?.guard).toBeNull();
  });

  it('asks the guard in preflight mode with no reason given, and shows its refusal', async () => {
    const u = await newUser('guard-preflight');
    const checks: OutboundCallCheck[] = [];
    const guard: OutboundCallGuard = async (_tx, _env, check) => {
      checks.push(check);
      return { kind: 'refuse', guard: REFUSAL };
    };
    const r = await preflightTo(appWith(guard), u);
    expect(r.body.data?.guard).toEqual(REFUSAL);
    expect(checks[0]).toMatchObject({ mode: 'preflight', toE164: PHONE, attestation: null });
  });

  it('does not ask the guard about a call consent already blocks', async () => {
    const u = await newUser('guard-preflight-dnc');
    const contactId = await contactWith(u, 'do_not_contact');
    let asked = 0;
    const guard: OutboundCallGuard = async () => {
      asked += 1;
      return { kind: 'refuse', guard: REFUSAL };
    };
    const r = await send(
      appWith(guard),
      u,
      'GET',
      `/api/v1/calls/preflight?contactId=${contactId}`,
    );
    expect(r.body.data).toMatchObject({ decision: { outcome: 'blocked' }, guard: null });
    expect(asked).toBe(0);
  });
});
