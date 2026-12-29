import { env } from 'cloudflare:workers';
import { providerEventRaw } from '@knoqra/db';
import { eq, like } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { type ProviderWebhookDelivery, withExtensions } from '../src/extensions';
import { handleProviderEvents } from '../src/queue/consumer';
import { offerToExtensions } from '../src/routes/webhooks';
import { withAdminDb } from './helpers';

/*
 * Events the core does not model go to the extensions. One an extension calls recoverable is kept,
 * trimmed, until it is handled, so provider-event-recovery can hand it over again.
 */

const run = crypto.randomUUID();
const body = (id: string) => ({ id, url: 'https://files.example.test/signed', text: 'private' });

const rowsOf = (id: string) =>
  withAdminDb((db) =>
    db
      .select()
      .from(providerEventRaw)
      .where(like(providerEventRaw.externalEventId, `%${id}`)),
  );

function extended(handle: (delivery: ProviderWebhookDelivery) => Promise<boolean>): Env {
  return withExtensions(env as unknown as Env, [
    {
      name: 'test',
      providerWebhook: (_env, delivery) => handle(delivery),
      recoverableWebhook: ({ eventType, body: sent }) => {
        const { id } = sent as { id: string };
        return eventType === 'file.saved' ? { id, body: { id } } : null;
      },
    },
  ]);
}

const offer = (e: Env, id: string, eventType = 'file.saved', orgId: string | null = null) =>
  offerToExtensions(e, 'telnyx', orgId, () => undefined)?.({ eventType, body: body(id) });

async function consume(e: Env, rawEventId: string) {
  const ack = vi.fn();
  const retry = vi.fn();
  const messages = [{ id: rawEventId, attempts: 1, body: { rawEventId }, ack, retry }];
  await handleProviderEvents({ queue: 'q', messages } as never, e);
  return { acked: ack.mock.calls.length, retried: retry.mock.calls.length };
}

afterEach(async () => {
  await withAdminDb((db) =>
    db.delete(providerEventRaw).where(like(providerEventRaw.externalEventId, `%${run}%`)),
  );
  vi.restoreAllMocks();
});

describe('events kept for an extension', () => {
  it('keeps nothing once the extension handled the event, or when it is not recoverable', async () => {
    const id = `ok-${run}`;
    const handle = vi.fn(async () => {
      // Kept while the extension works on it, so a Worker that dies here loses nothing.
      if ((await rowsOf(id)).length !== 1) throw new Error('not kept');
      return true;
    });
    await offer(extended(handle), id);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(await rowsOf(id)).toEqual([]);

    const line = `line-${run}`;
    const failing = extended(async () => {
      throw new Error('down');
    });
    await expect(offer(failing, line, 'call.transcription')).rejects.toThrow('down');
    expect(await rowsOf(line)).toEqual([]);
  });

  it('keeps a failed event, trimmed, and hands it over again from the queue until it works', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = `fail-${run}`;
    const seen: ProviderWebhookDelivery[] = [];
    let down = true;
    const e = extended(async (delivery) => {
      seen.push(delivery);
      if (down) throw new Error('down');
      return true;
    });
    // The provider still gets its 500, and its own second delivery keeps no second row.
    await expect(offer(e, id)).rejects.toThrow('down');
    await expect(offer(e, id)).rejects.toThrow('down');
    const [row, ...more] = await rowsOf(id);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ status: 'pending', attempts: 0, organizationId: null });
    // No link and no text: only what the extension asked to keep.
    expect(row?.body).toEqual({ id });

    expect(await consume(e, row?.id as string)).toEqual({ acked: 0, retried: 1 });
    expect(await rowsOf(id)).toHaveLength(1);
    down = false;
    expect(await consume(e, row?.id as string)).toEqual({ acked: 1, retried: 0 });
    expect(seen.at(-1)).toMatchObject({
      provider: 'telnyx',
      eventType: 'file.saved',
      body: { id },
      connectorOrgId: null,
      replay: true,
    });
    expect(await rowsOf(id)).toEqual([]);
    // A queue message for a row that is gone does nothing.
    const calls = seen.length;
    await consume(e, row?.id as string);
    expect(seen).toHaveLength(calls);
  });

  it('still hands the event over when it cannot be kept', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const handle = vi.fn(async () => true);
    const e = { ...extended(handle), DATABASE_URL: 'postgres://x:x@127.0.0.1:1/x' } as Env;
    await offer(e, `nodb-${run}`);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('keeps the workspace whose own key verified the event', async () => {
    const id = `org-${run}`;
    const orgId = `org_${run}`;
    const e = extended(async (delivery) => {
      if (!delivery.replay) throw new Error('down');
      return delivery.connectorOrgId === orgId;
    });
    await expect(offer(e, id, 'file.saved', orgId)).rejects.toThrow('down');
    const [row] = await rowsOf(id);
    expect(row).toMatchObject({ organizationId: orgId });
    expect(row?.externalEventId).toContain(orgId);
    await withAdminDb((db) =>
      db.delete(providerEventRaw).where(eq(providerEventRaw.id, row?.id as string)),
    );
  });
});
