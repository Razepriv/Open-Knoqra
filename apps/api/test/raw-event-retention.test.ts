import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { channelRoute, message, providerEventRaw, withTenant } from '@knoqra/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { reconcileJob } from '../src/cron/jobs';
import { cronJobsOf, handleScheduled } from '../src/cron/run';
import type { Env } from '../src/env';
import { handleProviderEvents } from '../src/queue/consumer';
import { adapterFor, ingestWebhook } from '../src/routes/webhooks';
import {
  api,
  get,
  PASSWORD,
  phoneNumbersFetch,
  saveTelnyxCredential,
  seedSyncedNumber,
  sendersRequest,
  signUp,
  uniqueEmail,
  withAdminDb,
  withAppDb,
} from './helpers';

/*
 * Raw provider events hold whole webhook bodies: message text, both numbers, media links. One that
 * arrives on a shared URL (the platform's `/webhooks/telnyx`, or KNOQRA Cloud's platform URL) is
 * stored before its workspace is known. Once the consumer applies it to a workspace it belongs to
 * that workspace, so closing the workspace deletes it; one that never reaches a workspace is
 * deleted by the daily purge after a short retention.
 */

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };

interface Org {
  cookie: string;
  orgId: string;
}

/** Business numbers used only by this file; their telnyx routes are cleared before the run. */
const NUMBERS = ['+12025550192', '+12025550193', '+12025550194', '+12025550195'];
let numberSeq = 0;
const nextNumber = () => {
  const n = NUMBERS[numberSeq];
  numberSeq += 1;
  if (!n) throw new Error('out of business test numbers');
  return n;
};

// --- Ed25519 signing for the shared Telnyx URL --------------------------------------------------

type KeyPair = { publicKey: CryptoKey; privateKey: CryptoKey };
const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
  'sign',
  'verify',
])) as KeyPair;
const publicKeyBase64 = toBase64(
  new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer),
);

async function signTelnyx(body: Uint8Array): Promise<Headers> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const prefix = new TextEncoder().encode(`${timestamp}|`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'Ed25519' }, keys.privateKey, signed),
  );
  return new Headers({
    'telnyx-signature-ed25519': toBase64(signature),
    'telnyx-timestamp': timestamp,
  });
}

const liveEnv = {
  ...(env as unknown as Env),
  PROVIDER: 'telnyx',
  TELNYX_PUBLIC_KEY: publicKeyBase64,
} as Env;

function inboundSms(spec: { from: string; to: string; text: string }) {
  return JSON.stringify({
    data: {
      record_type: 'event',
      id: crypto.randomUUID(),
      event_type: 'message.received',
      occurred_at: new Date().toISOString(),
      payload: {
        record_type: 'message',
        direction: 'inbound',
        id: crypto.randomUUID(),
        type: 'SMS',
        from: { phone_number: spec.from },
        to: [{ phone_number: spec.to }],
        text: spec.text,
        errors: [],
      },
    },
    meta: { attempt: 1, delivered_to: 'https://hooks.example.test/webhooks/telnyx' },
  });
}

/**
 * Signs and ingests a Telnyx body, then runs the queue consumer on it. Without `organizationId` it
 * goes in exactly as POST /webhooks/telnyx stores it (no workspace); with one, as a connection's
 * own webhook URL stores it. Returns the raw event id.
 */
async function deliver(body: string, organizationId?: string): Promise<string> {
  const adapter = adapterFor('telnyx', liveEnv);
  if (!adapter) throw new Error('telnyx adapter unavailable');
  const bytes = new TextEncoder().encode(body);
  const sent: string[] = [];
  const queued = {
    ...liveEnv,
    PROVIDER_EVENTS: { send: async (m: { rawEventId: string }) => void sent.push(m.rawEventId) },
  } as unknown as Env;
  const result = await ingestWebhook(
    queued,
    adapter,
    await signTelnyx(bytes),
    bytes,
    organizationId ? { organizationId } : {},
  );
  expect(result.status).toBe(200);
  const rawEventId = sent[0];
  if (!rawEventId) throw new Error('not queued');
  const msg = { body: { rawEventId }, ack: vi.fn(), retry: vi.fn() };
  const batch = { messages: [msg] } as unknown as MessageBatch<{ rawEventId: string }>;
  await handleProviderEvents(batch, liveEnv);
  expect(msg.ack).toHaveBeenCalledTimes(1);
  return rawEventId;
}

/** A personal workspace whose live SMS sender is a synced Telnyx number. */
async function orgWithSender(label: string): Promise<Org & { number: string }> {
  const cookie = await signUp(uniqueEmail(label), `Owner ${label}`);
  const me = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
  }>;
  if (!me.data) throw new Error('no active organization');
  const orgId = me.data.organization.id;
  await saveTelnyxCredential(orgId, null);
  const number = nextNumber();
  await seedSyncedNumber(orgId, number);
  const r = await sendersRequest(
    phoneNumbersFetch([number]).impl,
    liveEnv,
    '/api/v1/messaging/senders/sms',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ address: number }),
    },
  );
  expect(r.status).toBe(200);
  return { cookie, orgId, number };
}

const rawRow = async (rawEventId: string) => {
  const [row] = await withAdminDb((db) =>
    db
      .select({
        organizationId: providerEventRaw.organizationId,
        status: providerEventRaw.status,
      })
      .from(providerEventRaw)
      .where(eq(providerEventRaw.id, rawEventId)),
  );
  return row ?? null;
};

const receivedDaysAgo = (rawEventId: string, days: number) =>
  withAdminDb((db) =>
    db
      .update(providerEventRaw)
      .set({ receivedAt: sql`now() - make_interval(days => ${days})` })
      .where(eq(providerEventRaw.id, rawEventId)),
  );

/**
 * Runs the daily jobs (03:15 UTC) as the Worker's scheduled handler does, all but the ledger
 * reconciliation, which would ask Telnyx for every connected workspace's usage.
 */
async function runDailyJobs(): Promise<void> {
  const ctx = createExecutionContext();
  const controller = {
    cron: '15 3 * * *',
    scheduledTime: Date.now(),
    noRetry: () => undefined,
  } as unknown as ScheduledController;
  const jobs = cronJobsOf(liveEnv).filter((job) => job.name !== reconcileJob.name);
  await handleScheduled(controller, liveEnv, ctx, jobs);
  await waitOnExecutionContext(ctx);
}

beforeAll(async () => {
  await withAdminDb((db) =>
    db
      .delete(channelRoute)
      .where(and(eq(channelRoute.provider, 'telnyx'), inArray(channelRoute.address, NUMBERS))),
  );
});

describe('raw events from the shared Telnyx URL', () => {
  it('belong to the workspace they were applied to, and go when it closes', async () => {
    const org = await orgWithSender('raw-close');
    const shared = await deliver(
      inboundSms({ from: '+12025550101', to: org.number, text: 'retention-marker' }),
    );
    const own = await deliver(
      inboundSms({ from: '+12025550102', to: org.number, text: 'per-connection' }),
      org.orgId,
    );
    const landed = await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx.select({ body: message.body }).from(message).where(eq(message.direction, 'inbound')),
      ),
    );
    expect(landed.map((m) => m.body).sort()).toEqual(['per-connection', 'retention-marker']);

    const closed = await api('/api/v1/me', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie: org.cookie },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(closed.status).toBe(200);
    const left = await withAdminDb((db) =>
      db.select().from(message).where(eq(message.organizationId, org.orgId)),
    );
    expect(left).toEqual([]);
    expect(await rawRow(shared)).toBeNull();
    expect(await rawRow(own)).toBeNull();
  });

  it('are purged by the daily job once they are a week old and no workspace took them', async () => {
    const org = await orgWithSender('raw-purge');
    // No route for this number: nothing applies it, so it stays without a workspace.
    const stray = await deliver(
      inboundSms({ from: '+12025550103', to: '+12025550196', text: 'nobody' }),
    );
    const fresh = await deliver(
      inboundSms({ from: '+12025550104', to: '+12025550196', text: 'nobody yet' }),
    );
    const applied = await deliver(
      inboundSms({ from: '+12025550105', to: org.number, text: 'kept with the workspace' }),
    );
    expect(await rawRow(stray)).toEqual({ organizationId: null, status: 'ignored' });
    await receivedDaysAgo(stray, 8);
    await receivedDaysAgo(applied, 8);

    await runDailyJobs();

    expect(await rawRow(stray)).toBeNull();
    // Kept: a day-old stray still covers a redelivery of the same event, and an applied event is
    // removed with its workspace.
    expect(await rawRow(fresh)).toEqual({ organizationId: null, status: 'ignored' });
    expect(await rawRow(applied)).toEqual({ organizationId: org.orgId, status: 'processed' });
  });
});
