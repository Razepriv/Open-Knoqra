import { env } from 'cloudflare:workers';
import { type NewProviderEventRaw, providerEventRaw } from '@knoqra/db';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runProviderEventRecovery } from '../src/cron/jobs';
import type { Env } from '../src/env';
import { ENQUEUE_FAILED } from '../src/events/raw-event';
import { handleProviderEvents } from '../src/queue/consumer';
import { withAdminDb } from './helpers';

/*
 * The provider-event-recovery cron job: stored events the queue gave up on, or never got, are sent
 * again. The database is shared with other test files, so each check looks only at its own rows.
 */

const MINUTE = 60_000;
const mine: string[] = [];

async function store(ageMinutes: number, over: Partial<NewProviderEventRaw>): Promise<string> {
  const id = `pe_rec_${crypto.randomUUID()}`;
  mine.push(id);
  await withAdminDb((db) =>
    db.insert(providerEventRaw).values({
      id,
      provider: 'fake',
      externalEventId: id,
      eventType: 'message.received',
      body: {},
      receivedAt: new Date(Date.now() - ageMinutes * MINUTE),
      ...over,
    }),
  );
  return id;
}

const row = async (id: string) =>
  (
    await withAdminDb((db) => db.select().from(providerEventRaw).where(eq(providerEventRaw.id, id)))
  )[0];

function spy(fail = false) {
  const sent: string[] = [];
  const queue = {
    send: async (m: { rawEventId: string }) => {
      if (fail) throw new Error('queue unavailable');
      sent.push(m.rawEventId);
    },
  };
  return { sent, env: { ...env, PROVIDER_EVENTS: queue } as unknown as Env };
}

afterEach(async () => {
  await withAdminDb((db) =>
    db.delete(providerEventRaw).where(inArray(providerEventRaw.id, mine.splice(0))),
  );
  vi.restoreAllMocks();
});

describe('provider event recovery', () => {
  it('sends again what the queue lost or gave up on, oldest first, and reopens it', async () => {
    const never = await store(3, {});
    const refused = await store(1, { status: 'parked', parkReason: ENQUEUE_FAILED });
    const dead = await store(40, { status: 'dead_lettered', attempts: 6 });
    const lost = await store(80, { attempts: 2 });
    const s = spy();
    await runProviderEventRecovery(s.env);
    expect(s.sent.filter((id) => mine.includes(id))).toEqual([lost, dead, never, refused]);
    for (const id of [never, refused, dead, lost]) {
      expect(await row(id)).toMatchObject({ status: 'pending', parkReason: null });
    }
  });

  it('leaves alone what is final, parked, still in the queue, waiting, too old, or a ring', async () => {
    await store(30, { status: 'processed', processedAt: new Date() });
    await store(30, { status: 'ignored', processedAt: new Date() });
    await store(30, { status: 'parked', parkReason: 'unknown_call' });
    await store(1, {});
    await store(30, { attempts: 2 });
    // 12 attempts wait 144 minutes from arrival.
    await store(120, { status: 'dead_lettered', attempts: 12 });
    await store(49 * 60, { status: 'dead_lettered', attempts: 6 });
    await store(60, { status: 'dead_lettered', attempts: 6, eventType: 'call.initiated' });
    const s = spy();
    await runProviderEventRecovery(s.env);
    expect(s.sent.filter((id) => mine.includes(id))).toEqual([]);
  });

  it('keeps an event for the next run when the queue is still down', async () => {
    const dead = await store(40, { status: 'dead_lettered', attempts: 6 });
    await expect(runProviderEventRecovery(spy(true).env)).rejects.toThrow('queue unavailable');
    expect(await row(dead)).toMatchObject({ status: 'parked', parkReason: ENQUEUE_FAILED });
    const s = spy();
    await runProviderEventRecovery(s.env);
    expect(s.sent).toContain(dead);
  });

  it('waits longer before each retry of an event that keeps failing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = { ...env, DATABASE_URL: 'postgres://x:x@127.0.0.1:1/x' } as Env;
    const retry = vi.fn();
    const messages = [1, 3, 9].map((attempts) => ({
      attempts,
      body: { rawEventId: 'pe_missing' },
      ack: vi.fn(),
      retry,
    }));
    await handleProviderEvents({ queue: 'q', messages } as never, broken);
    expect(retry.mock.calls.map(([o]) => o.delaySeconds)).toEqual([2, 60, 900]);
  });
});
