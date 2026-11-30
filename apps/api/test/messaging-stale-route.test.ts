import { env } from 'cloudflare:workers';
import {
  channelConnection,
  channelRoute,
  contact,
  contactPermissionEvent,
  type Database,
  message,
  phoneNumber,
  providerEventRaw,
  withTenant,
} from '@knoqra/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { messagingStatusOrg } from '../src/cron/jobs';
import type { Env } from '../src/env';
import { logger } from '../src/lib/logger';
import { routeHoldsNumber } from '../src/messaging/routing';
import { handleProviderEvents } from '../src/queue/consumer';
import { adapterFor, ingestWebhook } from '../src/routes/webhooks';
import {
  get,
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
 * Inbound SMS and WhatsApp follow a number's current owner. A workspace whose number left its own
 * Telnyx account keeps the number's route while its number sync cannot finish (a revoked key) or
 * cannot read WhatsApp. On the shared webhook URL such a route must not deliver the new owner's
 * contacts into the old workspace, and the new owner must be able to claim the number as its
 * sender.
 */

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };
type Channel = 'sms' | 'whatsapp';

interface Org {
  cookie: string;
  orgId: string;
}

/** Business numbers used only by this file; their telnyx routes are cleared before the run. */
const NUMBERS = [160, 161, 162, 163, 164, 165, 166, 167, 168, 169].map((n) => `+12025550${n}`);
let numberSeq = 0;
const nextNumber = () => {
  const n = NUMBERS[numberSeq];
  numberSeq += 1;
  if (!n) throw new Error('out of business test numbers');
  return n;
};

/** Contact numbers are per workspace, so reusing them across workspaces is fine. */
let contactSeq = 100;
const nextContact = () => {
  contactSeq += 1;
  if (contactSeq > 149) throw new Error('out of 555-01xx contact test numbers');
  return `+1202555${String(contactSeq).padStart(4, '0')}`;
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

/** An inbound Telnyx message to `to`, shaped like the provider fixtures. */
function inbound(spec: { type: 'SMS' | 'WHATSAPP'; from: string; to: string; text: string }) {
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
        type: spec.type,
        from: { phone_number: spec.from },
        to: [{ phone_number: spec.to }],
        ...(spec.type === 'WHATSAPP'
          ? { body: { type: 'text', text: { body: spec.text } } }
          : { text: spec.text }),
        errors: [],
      },
    },
    meta: { attempt: 1, delivered_to: 'https://hooks.example.test/webhooks/telnyx' },
  });
}

/**
 * Signs and ingests through the shared `/webhooks/telnyx` adapter (stored with no workspace), then
 * runs the queue consumer. Returns the raw event id.
 */
async function deliverShared(body: string): Promise<string> {
  const adapter = adapterFor('telnyx', liveEnv);
  if (!adapter) throw new Error('telnyx adapter unavailable');
  const bytes = new TextEncoder().encode(body);
  const sent: string[] = [];
  const queued = {
    ...liveEnv,
    PROVIDER_EVENTS: { send: async (m: { rawEventId: string }) => void sent.push(m.rawEventId) },
  } as unknown as Env;
  const result = await ingestWebhook(queued, adapter, await signTelnyx(bytes), bytes);
  expect(result.status).toBe(200);
  const rawEventId = sent[0];
  if (!rawEventId) throw new Error('not queued');
  const msg = { body: { rawEventId }, ack: vi.fn(), retry: vi.fn() };
  const batch = { messages: [msg] } as unknown as MessageBatch<{ rawEventId: string }>;
  await handleProviderEvents(batch, liveEnv);
  expect(msg.ack).toHaveBeenCalledTimes(1);
  return rawEventId;
}

async function newOrg(label: string): Promise<Org> {
  const cookie = await signUp(uniqueEmail(label), `Owner ${label}`);
  const me = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
  }>;
  if (!me.data) throw new Error('no active organization');
  const org = { cookie, orgId: me.data.organization.id };
  await saveTelnyxCredential(org.orgId, null);
  return org;
}

const tenant = <T>(org: Org, fn: Parameters<typeof withTenant<T>>[2]) =>
  withAppDb((db) => withTenant(db, org.orgId, fn));

/** PUT /api/v1/messaging/senders/{channel} for `address`, with Telnyx confirming the number. */
function claimSender(org: Org, channel: Channel, address: string) {
  return sendersRequest(
    phoneNumbersFetch([address]).impl,
    liveEnv,
    `/api/v1/messaging/senders/${channel}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: org.cookie },
      body: JSON.stringify({ address }),
    },
  );
}

/** A synced number made the channel's sender through the owner-only route. */
async function senderOn(org: Org, channel: Channel, address = nextNumber()): Promise<string> {
  await seedSyncedNumber(org.orgId, address);
  const r = await claimSender(org, channel, address);
  expect(r.status).toBe(200);
  return address;
}

/** The workspace whose route the address resolves to, or null. */
async function routedTo(channel: Channel, address: string): Promise<string | null> {
  const [row] = await withAdminDb((db) =>
    db
      .select({ orgId: channelRoute.organizationId })
      .from(channelRoute)
      .where(
        and(
          eq(channelRoute.provider, 'telnyx'),
          eq(channelRoute.channel, channel),
          eq(channelRoute.address, address),
        ),
      ),
  );
  return row?.orgId ?? null;
}

/**
 * The number's last proof in the workspace is `hours` old: its syncs have been failing since (a
 * revoked key), so nothing has listed the number for it in that time.
 */
async function lastSyncedHoursAgo(org: Org, e164: string, hours: number): Promise<void> {
  await withAdminDb((db) =>
    db
      .update(phoneNumber)
      .set({ lastSyncedAt: sql`now() - make_interval(hours => ${hours})` })
      .where(and(eq(phoneNumber.organizationId, org.orgId), eq(phoneNumber.e164, e164))),
  );
}

/** What an inbound text from `from` left in the workspace: messages, contacts, consent changes. */
async function traces(org: Org, from: string) {
  return tenant(org, async (tx) => {
    const contacts = await tx.select().from(contact).where(eq(contact.phoneE164, from));
    const ids = contacts.map((c) => c.id);
    const messages =
      ids.length === 0
        ? []
        : await tx
            .select({ body: message.body })
            .from(message)
            .innerJoin(contact, eq(contact.id, message.contactId))
            .where(inArray(contact.id, ids));
    const consent =
      ids.length === 0
        ? []
        : await tx
            .select({ status: contactPermissionEvent.status })
            .from(contactPermissionEvent)
            .where(inArray(contactPermissionEvent.contactId, ids));
    return { contacts: contacts.length, messages, consent: consent.map((c) => c.status) };
  });
}

const rawStatus = async (rawEventId: string) => {
  const [row] = await withAdminDb((db) =>
    db
      .select({ status: providerEventRaw.status })
      .from(providerEventRaw)
      .where(eq(providerEventRaw.id, rawEventId)),
  );
  return row?.status;
};

/** Every Telnyx read answers 401: the workspace's saved key was revoked at Telnyx. */
const revokedKeyFetch = (async () =>
  Response.json(
    { errors: [{ code: '10009', title: 'Authentication failed' }] },
    { status: 401 },
  )) as unknown as typeof fetch;

beforeAll(async () => {
  await withAdminDb((db) =>
    db
      .delete(channelRoute)
      .where(and(eq(channelRoute.provider, 'telnyx'), inArray(channelRoute.address, NUMBERS))),
  );
});

describe('a number that left the workspace that routes it', () => {
  it('lets the new owner claim it as a sender once the old workspace no longer proves it', async () => {
    const former = await newOrg('stale-claim-a');
    const number = await senderOn(former, 'sms');

    // The old workspace's key was revoked: its sync stops before any clean-up, the route stays.
    await expect(
      withAppDb((db) => messagingStatusOrg(db, liveEnv, former.orgId, revokedKeyFetch)),
    ).rejects.toThrow();
    expect(await routedTo('sms', number)).toBe(former.orgId);
    await lastSyncedHoursAgo(former, number, 48);

    // The number is now in another workspace's account, and its sync lists it.
    const owner = await newOrg('stale-claim-b');
    await seedSyncedNumber(owner.orgId, number);
    const r = await claimSender(owner, 'sms', number);
    expect(r.status).toBe(200);
    expect(await routedTo('sms', number)).toBe(owner.orgId);
    // The old workspace's sender for the number went with its route.
    const left = await tenant(former, (tx) =>
      tx.select().from(channelConnection).where(eq(channelConnection.channel, 'sms')),
    );
    expect(left).toEqual([]);
  });

  it('keeps refusing the claim while the routed workspace still proves the number', async () => {
    // Two workspaces on one Telnyx account both list the number: the first sender keeps it.
    const first = await newOrg('stale-fresh-a');
    const number = await senderOn(first, 'sms');
    const second = await newOrg('stale-fresh-b');
    await seedSyncedNumber(second.orgId, number);

    const r = await claimSender(second, 'sms', number);
    expect(r.status).toBe(409);
    expect(((await r.json()) as Envelope<never>).error?.code).toBe('validation_error');
    expect(await routedTo('sms', number)).toBe(first.orgId);
  });

  it('does not deliver the new owner’s inbound texts into the old workspace', async () => {
    const former = await newOrg('stale-inbound-a');
    const number = await senderOn(former, 'sms');
    await lastSyncedHoursAgo(former, number, 48);
    const owner = await newOrg('stale-inbound-b');
    await seedSyncedNumber(owner.orgId, number);

    // Before the new owner claims the number: nothing lands in the old workspace.
    const from = nextContact();
    const rawEventId = await deliverShared(
      inbound({ type: 'SMS', from, to: number, text: 'STOP' }),
    );
    expect(await traces(former, from)).toEqual({ contacts: 0, messages: [], consent: [] });
    expect(await traces(owner, from)).toEqual({ contacts: 0, messages: [], consent: [] });
    expect(await rawStatus(rawEventId)).toBe('ignored');

    // Once it claims the number, the next text and its STOP land in the new owner's workspace.
    expect((await claimSender(owner, 'sms', number)).status).toBe(200);
    await deliverShared(inbound({ type: 'SMS', from, to: number, text: 'STOP' }));
    expect(await traces(owner, from)).toEqual({
      contacts: 1,
      messages: [{ body: 'STOP' }],
      consent: ['opted_out'],
    });
    expect(await traces(former, from)).toEqual({ contacts: 0, messages: [], consent: [] });
  });

  it('does not deliver to a workspace whose last sync no longer lists the number', async () => {
    const former = await newOrg('stale-inactive');
    const number = await senderOn(former, 'whatsapp');
    // The sync marked the number inactive but could not read WhatsApp, so the sender stayed.
    await tenant(former, (tx) =>
      tx.update(phoneNumber).set({ status: 'inactive' }).where(eq(phoneNumber.e164, number)),
    );

    const from = nextContact();
    const rawEventId = await deliverShared(
      inbound({ type: 'WHATSAPP', from, to: number, text: 'Hello?' }),
    );
    expect(await traces(former, from)).toEqual({ contacts: 0, messages: [], consent: [] });
    expect(await rawStatus(rawEventId)).toBe('ignored');
  });

  it('still delivers to a workspace whose syncs fail when no one else lists the number', async () => {
    // A provider outage must not lose a workspace's inbound texts.
    const org = await newOrg('stale-outage');
    const number = await senderOn(org, 'sms');
    await lastSyncedHoursAgo(org, number, 48);

    const from = nextContact();
    await deliverShared(inbound({ type: 'SMS', from, to: number, text: 'Still there?' }));
    expect(await traces(org, from)).toEqual({
      contacts: 1,
      messages: [{ body: 'Still there?' }],
      consent: [],
    });
  });
});

describe('a database whose owner cannot read every workspace', () => {
  /** Rolls the owner change back: nothing outside this transaction ever sees it. */
  class Undo extends Error {}

  it('cannot tell who holds a number, so a claim changes nothing', async () => {
    const former = await newOrg('stale-norls-a');
    const number = await senderOn(former, 'sms');
    await lastSyncedHoursAgo(former, number, 48);
    const owner = await newOrg('stale-norls-b');
    await seedSyncedNumber(owner.orgId, number);

    const role = sql.raw(`knoqra_test_norls_${crypto.randomUUID().replaceAll('-', '')}`);
    const answers: Record<string, unknown> = {};
    await withAdminDb((db) =>
      db
        .transaction(async (tx) => {
          const holds = async (orgId: string) =>
            (
              await tx.execute<{ holds: boolean | null }>(
                sql`select public.knoqra_holds_number(${orgId}, 'telnyx', ${number}) as holds`,
              )
            ).rows[0]?.holds;
          // The migrating role here is a superuser: the check can tell.
          answers.formerWithBypass = await holds(former.orgId);
          answers.ownerWithBypass = await holds(owner.orgId);

          // An owner with CREATEROLE only, as self-host setup accepts: forced row-level security
          // hides every workspace's rows from it.
          await tx.execute(sql`create role ${role} nologin nosuperuser nobypassrls`);
          await tx.execute(
            sql`grant select on public.phone_number, public.channel_route, public.channel_connection to ${role}`,
          );
          await tx.execute(sql`grant delete on public.channel_connection to ${role}`);
          await tx.execute(
            sql`alter function public.knoqra_holds_number(text, text, text) owner to ${role}`,
          );
          await tx.execute(
            sql`alter function public.knoqra_take_over_route(text, text, text, text) owner to ${role}`,
          );
          await tx.execute(sql`set local role knoqra_app`);
          answers.formerWithoutBypass = await holds(former.orgId);
          answers.ownerWithoutBypass = await holds(owner.orgId);
          await tx.execute(sql`select set_config('app.org_id', ${owner.orgId}, true)`);
          const [claim] = (
            await tx.execute<{ free: boolean }>(
              sql`select public.knoqra_take_over_route(${owner.orgId}, 'telnyx', 'sms', ${number}) as free`,
            )
          ).rows;
          answers.claim = claim?.free;
          const [route] = (
            await tx.execute<{ org: string }>(
              sql`select organization_id as org from public.channel_route
                  where provider = 'telnyx' and channel = 'sms' and address = ${number}`,
            )
          ).rows;
          answers.routedTo = route?.org;
          throw new Undo();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Undo)) throw error;
        }),
    );

    expect(answers).toEqual({
      formerWithBypass: false,
      ownerWithBypass: true,
      formerWithoutBypass: null,
      ownerWithoutBypass: null,
      // A route held elsewhere stays where it is, as before the check existed.
      claim: false,
      routedTo: former.orgId,
    });
    expect(await routedTo('sms', number)).toBe(former.orgId);
  });

  it('keeps routing as before when the database cannot tell, and says so once', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const cannotTell = {
      execute: async () => ({ rows: [{ holds: null }] }),
    } as unknown as Database;
    expect(await routeHoldsNumber(cannotTell, 'telnyx', 'org-1', '+12025550101')).toBe(true);
    expect(await routeHoldsNumber(cannotTell, 'telnyx', 'org-2', '+12025550102')).toBe(true);
    expect(
      warn.mock.calls.filter(([event]) => event === 'messaging.route_check_unavailable'),
    ).toHaveLength(1);
    warn.mockRestore();
  });
});

describe('a number sync that cannot read WhatsApp', () => {
  it('still removes a WhatsApp sender whose number the account no longer lists', async () => {
    const org = await newOrg('stale-wa-sync');
    const gone = await senderOn(org, 'whatsapp');
    const kept = nextNumber();
    await seedSyncedNumber(org.orgId, kept);

    // Telnyx lists only `kept`; its WhatsApp reads fail with 403 (a restricted key).
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/v2/phone_numbers') {
        return Response.json({
          data: [
            {
              id: `tn-${kept.slice(1)}`,
              phone_number: kept,
              status: 'active',
              connection_id: '1234567890',
              messaging_profile_id: 'profile-1',
            },
          ],
          meta: { page_number: 1, total_pages: 1 },
        });
      }
      if (url.pathname === '/v2/10dlc/phone_number_campaigns') {
        return Response.json({ records: [] });
      }
      if (url.pathname.startsWith('/v2/whatsapp/')) {
        return Response.json({ errors: [{ code: '10010' }] }, { status: 403 });
      }
      throw new Error(`unexpected network call: ${url.pathname}`);
    }) as typeof fetch;
    await withAppDb((db) => messagingStatusOrg(db, liveEnv, org.orgId, fetchImpl));

    const [row] = await tenant(org, (tx) =>
      tx.select().from(phoneNumber).where(eq(phoneNumber.e164, gone)),
    );
    expect(row?.status).toBe('inactive');
    expect(await routedTo('whatsapp', gone)).toBeNull();
  });
});
