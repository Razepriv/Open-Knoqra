import { createDb, type Database, type ProviderEventRaw, providerEventRaw } from '@knoqra/db';
import { and, eq } from 'drizzle-orm';
import { connectionString, type Env } from '../env';
import type { ProviderWebhookDelivery } from '../extensions';
import { logger } from '../lib/logger';

/*
 * Events the core does not model, handed to the extensions (ApiExtension.providerWebhook). They are
 * not stored as they come: they hold signed file links and what was said on a call. One an
 * extension calls recoverable (ApiExtension.recoverableWebhook) is kept as only what it asked to
 * keep, for as long as it is not handled: the row goes once it is. One that failed, or whose
 * Worker died, stays pending, and `provider-event-recovery` queues it like any lost event.
 */

/** Marks a kept extension event, before the provider's own event type and id. */
const EXTENSION_EVENT_PREFIX = 'ext:';

export const isExtensionEvent = (eventType: string): boolean =>
  eventType.startsWith(EXTENSION_EVENT_PREFIX);

/** Offers a delivery to each extension until one handles it. */
async function offer(env: Env, delivery: ProviderWebhookDelivery): Promise<void> {
  for (const extension of env.EXTENSIONS ?? []) {
    if (await extension.providerWebhook?.(env, delivery)) return;
  }
}

/** A provider's delivery: kept first when it is recoverable. Throws what the extension threw. */
export async function deliverToExtensions(
  env: Env,
  delivery: ProviderWebhookDelivery,
): Promise<void> {
  let keep: { id: string; body: unknown } | null = null;
  for (const extension of env.EXTENSIONS ?? []) {
    keep ??= extension.recoverableWebhook?.(delivery) ?? null;
  }
  if (keep === null) return offer(env, delivery);

  const { provider, eventType, connectorOrgId } = delivery;
  // Namespaced by the workspace on its own URL, as every delivery's id (routes/webhooks.ts).
  const externalEventId = `${EXTENSION_EVENT_PREFIX}${connectorOrgId === null ? '' : `${connectorOrgId}:`}${keep.id}`;
  const row = {
    provider,
    externalEventId,
    eventType: `${EXTENSION_EVENT_PREFIX}${eventType}`,
    body: keep.body,
    status: 'pending' as const,
    organizationId: connectorOrgId,
  };
  // Not kept or not removed: the provider's own redelivery, or a repeat of what was handled.
  await withDb(env, 'webhook.extension_event_not_kept', (db) =>
    db.insert(providerEventRaw).values(row).onConflictDoNothing(),
  );
  await offer(env, delivery);
  await withDb(env, 'webhook.extension_event_not_removed', (db) =>
    db
      .delete(providerEventRaw)
      .where(
        and(
          eq(providerEventRaw.provider, provider),
          eq(providerEventRaw.externalEventId, externalEventId),
        ),
      ),
  );
}

/** A kept event, from the queue: handed over again, and removed once handled. */
export async function replayToExtensions(
  env: Env,
  db: Database,
  raw: ProviderEventRaw,
): Promise<void> {
  const background: Promise<unknown>[] = [];
  await offer(env, {
    provider: raw.provider,
    eventType: raw.eventType.slice(EXTENSION_EVENT_PREFIX.length),
    body: raw.body,
    connectorOrgId: raw.organizationId ?? null,
    waitUntil: (promise) => void background.push(promise),
    replay: true,
  });
  await Promise.allSettled(background);
  await db.delete(providerEventRaw).where(eq(providerEventRaw.id, raw.id));
}

/** Best effort: a failure is logged, never thrown. */
async function withDb(
  env: Env,
  failure: string,
  fn: (db: Database) => Promise<unknown>,
): Promise<void> {
  try {
    const { db, close } = createDb(connectionString(env));
    try {
      await fn(db);
    } finally {
      await close();
    }
  } catch (error) {
    logger.warn(failure, { error });
  }
}
