import { emergencyCode } from '@knoqra/core';
import {
  createDb,
  type Database,
  type ProviderCredentialRow,
  providerEventRaw,
  withTenant,
} from '@knoqra/db';
import {
  PlivoWebhookAdapter,
  TelnyxWebhookAdapter,
  telnyxOutboundStart,
  type WebhookAdapter,
} from '@knoqra/providers';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  type ConnectorProvider,
  isConnectorProvider,
  isWebhookOrgId,
  openConnectionSecret,
} from '../connectors/registry';
import { connectionString, type Env } from '../env';
import { hangUpEmergencyNow } from '../events/call-guard';
import { deliverToExtensions } from '../events/extension-event';
import { markEnqueueFailed, takeEnqueueFailed } from '../events/raw-event';
import type { AppEnv } from '../lib/context';
import { fail, ok } from '../lib/envelope';
import { logger } from '../lib/logger';
import { isValidMasterKey, SecretEnvelopeError } from '../lib/secret-envelope';
import { connectionRefused, loadConnection } from '../lib/voice-provider';
import { adapterFor } from '../lib/webhook-adapter';
import { callEventFastPath } from '../queue/fast-path';

/** An unprocessed row older than this is treated as orphaned (its enqueue failed), not in flight. */
export const ORPHAN_AFTER_SECONDS = 60;

const MAX_LOGGED_EVENT_TYPE = 100;

export type IngestResult =
  | { status: 200; duplicate: boolean }
  | { status: 200; ignored: true }
  | { status: 400; error: 'invalid_payload' }
  | { status: 401; error: 'invalid_signature' };

/**
 * Verify, store once, queue once. The order is the contract: verify, parse, insert on conflict do
 * nothing, then send only when this request's insert created the row.
 *
 * Failure recovery: if the insert succeeds but `send` throws, the row is marked `enqueue_failed` and
 * the error propagates (a 500, so the provider retries). The retry loses the unique conflict, finds
 * the mark and sends the row, however soon it comes. An unprocessed row without the mark looks like
 * a concurrent duplicate, so it is sent again only once it is older than ORPHAN_AFTER_SECONDS.
 * Younger rows are assumed to be in flight. The `provider-event-recovery` cron job sends whatever is
 * still left, so no event depends on the provider trying again. The response is still `duplicate: true` either way. Every duplicate is also
 * offered to `afterDuplicate`, for work that cannot wait for the orphan re-send (an edition's own
 * fast path, which then makes sure it runs once).
 */
export async function ingestWebhook(
  env: Env,
  adapter: WebhookAdapter,
  headers: Headers,
  rawBody: Uint8Array,
  opts: {
    /**
     * Set for a per-connection URL: the workspace whose own key verified the delivery. The event
     * is stored with it (the handlers apply it to that workspace only) and its external id is
     * namespaced by it, so no workspace can pre-empt another's event ids.
     */
    organizationId?: string;
    /**
     * Runs once the event is stored and queued, for a delivery that created its row (never for a
     * duplicate). Must not throw or block: the emergency fast path schedules its work and returns.
     */
    afterStore?: (stored: { rawEventId: string; body: unknown }) => void;
    /**
     * Runs for every duplicate delivery: the delivery that stored the row may have answered 500
     * (so `afterStore` never ran) even when its queue send went through, and the queue may already
     * have applied the row by the time the repeat arrives. Must not throw or block, and must itself
     * make sure its work happens once.
     */
    afterDuplicate?: (stored: { rawEventId: string; body: unknown }) => void;
    /**
     * A verified event the core does not model, offered to the editions' extensions
     * (`ApiExtension.providerWebhook`, see `offerToExtensions`). Nothing is stored for it here.
     * May throw, which answers 500 so the provider delivers it again.
     */
    unmodeled?: (delivery: { eventType: string; body: unknown }) => Promise<void>;
  } = {},
): Promise<IngestResult> {
  if (!(await adapter.verify(headers, rawBody))) return { status: 401, error: 'invalid_signature' };
  const parsed = adapter.parse(rawBody);
  if (!parsed.ok) return { status: 400, error: 'invalid_payload' };
  if (parsed.value.kind === 'ignored') {
    const { eventType, body } = parsed.value;
    logger.debug('webhook.ignored', {
      provider: adapter.provider,
      eventType: eventType.slice(0, MAX_LOGGED_EVENT_TYPE),
    });
    if (opts.unmodeled && body !== undefined) await opts.unmodeled({ eventType, body });
    return { status: 200, ignored: true };
  }
  const event = parsed.value.event;
  const organizationId = opts.organizationId ?? null;
  const externalEventId =
    organizationId === null ? event.externalEventId : `${organizationId}:${event.externalEventId}`;

  const { db, close } = createDb(connectionString(env));
  try {
    const inserted = await db
      .insert(providerEventRaw)
      .values({
        provider: event.provider,
        externalEventId,
        eventType: event.type,
        body: parsed.value.body,
        status: 'pending',
        organizationId,
      })
      .onConflictDoNothing({
        target: [providerEventRaw.provider, providerEventRaw.externalEventId],
      })
      .returning({ id: providerEventRaw.id });

    const created = inserted[0];
    if (created) {
      await enqueue(env, db, created.id);
      opts.afterStore?.({ rawEventId: created.id, body: parsed.value.body });
      return { status: 200, duplicate: false };
    }

    const [existing] = await db
      .select({
        id: providerEventRaw.id,
        orphaned: sql<boolean>`${providerEventRaw.processedAt} is null and ${providerEventRaw.receivedAt} < now() - make_interval(secs => ${ORPHAN_AFTER_SECONDS})`,
      })
      .from(providerEventRaw)
      .where(
        and(
          eq(providerEventRaw.provider, event.provider),
          eq(providerEventRaw.externalEventId, externalEventId),
        ),
      );
    if (existing && ((await takeEnqueueFailed(db, existing.id)) || existing.orphaned)) {
      logger.warn('webhook.resend_orphaned', { provider: event.provider, rawEventId: existing.id });
      await enqueue(env, db, existing.id);
    }
    if (existing) {
      opts.afterDuplicate?.({ rawEventId: existing.id, body: parsed.value.body });
    }
    return { status: 200, duplicate: true };
  } finally {
    await close().catch((error: unknown) => logger.warn('db.close_failed', { error }));
  }
}

/** Queues a stored event. When the queue refuses it, the row says so and the error goes on. */
async function enqueue(env: Env, db: Database, rawEventId: string): Promise<void> {
  try {
    await env.PROVIDER_EVENTS.send({ rawEventId });
  } catch (error) {
    await markEnqueueFailed(db, rawEventId).catch((markError: unknown) =>
      logger.warn('webhook.mark_enqueue_failed', { rawEventId, error: markError }),
    );
    throw error;
  }
}

/**
 * The emergency fast path (`afterStore` for Telnyx deliveries). The queue delivers within its
 * one-second batch window plus a consumer start, so a 911 call would ring for a second or more
 * before the queue's guard cuts it. An outgoing `call.initiated` to an emergency number is hung up
 * from here instead, as soon as it is stored and queued, after the response in `waitUntil`. Every
 * other event returns at once. The queue's guard still runs: it finds the event already recorded,
 * or hangs up and records it itself when this path could not.
 */
export function emergencyFastPath(
  env: Env,
  connectorOrgId: string | null,
  deps: { waitUntil: (promise: Promise<unknown>) => void; fetch?: typeof fetch },
): (stored: { rawEventId: string; body: unknown }) => void {
  return ({ rawEventId, body }) => {
    const start = telnyxOutboundStart(body);
    if (start === null || emergencyCode(start.to) === null) return;
    const task = (async () => {
      const { db, close } = createDb(connectionString(env));
      try {
        await hangUpEmergencyNow(
          { env, db, rawEventId, connectorOrgId, ...(deps.fetch ? { fetch: deps.fetch } : {}) },
          body,
        );
      } finally {
        await close().catch((error: unknown) => logger.warn('db.close_failed', { error }));
      }
    })();
    try {
      deps.waitUntil(task);
    } catch {
      // No execution context: the task still runs, just unawaited.
    }
  };
}

/**
 * Offers a verified event the core does not model to each extension with a `providerWebhook`
 * hook, until one handles it (events/extension-event.ts, which keeps a recoverable one until
 * then). Undefined when no extension has one (the core alone drops it).
 */
export function offerToExtensions(
  env: Env,
  provider: string,
  connectorOrgId: string | null,
  waitUntil: (promise: Promise<unknown>) => void,
): ((delivery: { eventType: string; body: unknown }) => Promise<void>) | undefined {
  if (!(env.EXTENSIONS ?? []).some((extension) => extension.providerWebhook)) return undefined;
  return ({ eventType, body }) =>
    deliverToExtensions(env, { provider, eventType, body, connectorOrgId, waitUntil });
}

/** The request's `waitUntil`, for routes. */
const waitUntilOf =
  (c: { executionCtx: { waitUntil: (promise: Promise<unknown>) => void } }) =>
  (promise: Promise<unknown>): void =>
    c.executionCtx.waitUntil(promise);

/**
 * The core webhook routes' `afterStore`: the emergency fast path first (Telnyx), then the call
 * fast path (queue/fast-path.ts), which applies a call event at once instead of after the queue.
 */
function afterStoreOf(
  env: Env,
  provider: string,
  connectorOrgId: string | null,
  waitUntil: (promise: Promise<unknown>) => void,
): (stored: { rawEventId: string; body: unknown }) => void {
  const emergency =
    provider === 'telnyx' ? emergencyFastPath(env, connectorOrgId, { waitUntil }) : null;
  const calls = callEventFastPath(env, provider, { waitUntil });
  return (stored) => {
    emergency?.(stored);
    calls(stored);
  };
}

/** Webhook bodies above this size are rejected with a 413 before they are read. */
export const WEBHOOK_MAX_BYTES = 256 * 1024;

// The webhook adapters live in lib/webhook-adapter.ts (the messaging code reads them too without
// importing this route, whose call fast path reaches the queue consumer).
export { adapterFor };

export interface WebhookConnection {
  connection: ProviderCredentialRow;
  /** The opened secret: the Plivo auth token. Null for Telnyx, whose key is public. */
  secret: string | null;
}

/**
 * A workspace's connection for its own webhook URL, with what verifies its deliveries. Null when
 * the workspace has no connection to `provider`, or the secret cannot be opened.
 */
export async function openWebhookConnection(
  env: Env,
  provider: ConnectorProvider,
  orgId: string,
): Promise<WebhookConnection | null> {
  if (!isWebhookOrgId(orgId)) return null;
  const { db, close } = createDb(connectionString(env));
  try {
    // A connection the edition refuses (ApiExtension.connectionRefused) verifies nothing: its
    // key may no longer stand for the workspace's account, as for calls and logins.
    const connection = await withTenant(db, orgId, async (tx) => {
      const found = await loadConnection(tx);
      return found && !(await connectionRefused(tx, env, found)) ? found : null;
    });
    if (connection?.provider !== provider) return null;
    if (provider === 'telnyx') return { connection, secret: null };
    const masterKeyBase64 = env.CREDENTIALS_MASTER_KEY;
    if (!isValidMasterKey(masterKeyBase64)) return null;
    try {
      return { connection, secret: await openConnectionSecret(connection, masterKeyBase64) };
    } catch (error) {
      if (!(error instanceof SecretEnvelopeError)) throw error;
      logger.warn('webhook.connection_unsealable', { provider, orgId });
      return null;
    }
  } finally {
    await close().catch((error: unknown) => logger.warn('db.close_failed', { error }));
  }
}

/**
 * The adapter for a connection's own webhook URL, verified with that workspace's own key (the
 * Telnyx account's public key, or the Plivo auth token). Null when there is nothing to verify
 * with; the caller answers 401 either way, so the route does not reveal which workspaces exist.
 */
export function connectionAdapter(
  found: WebhookConnection | null,
  url: string,
): WebhookAdapter | null {
  if (found === null) return null;
  const { connection, secret } = found;
  if (connection.provider === 'telnyx') {
    return connection.webhookPublicKey
      ? new TelnyxWebhookAdapter({ publicKeyBase64: connection.webhookPublicKey })
      : null;
  }
  return secret === null ? null : new PlivoWebhookAdapter({ authToken: secret, url });
}

/** Provider-facing: not under /api, no tenant middleware, not in the OpenAPI document. */
export const webhooks = new Hono<AppEnv>()
  .use(
    '/webhooks/*',
    bodyLimit({
      maxSize: WEBHOOK_MAX_BYTES,
      onError: (c) => fail(c, 413, 'payload_too_large', 'Request body is too large.'),
    }),
  )
  .post('/webhooks/:provider', async (c) => {
    const adapter = adapterFor(c.req.param('provider'), c.env);
    if (!adapter) return fail(c, 404, 'not_found', 'Unknown provider.');

    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const unmodeled = offerToExtensions(c.env, adapter.provider, null, waitUntilOf(c));
    const result = await ingestWebhook(c.env, adapter, c.req.raw.headers, rawBody, {
      afterStore: afterStoreOf(c.env, adapter.provider, null, waitUntilOf(c)),
      ...(unmodeled ? { unmodeled } : {}),
    });
    if (result.status === 401) return fail(c, 401, 'invalid_signature', 'Signature check failed.');
    if (result.status === 400) return fail(c, 400, 'invalid_payload', 'Unrecognized payload.');
    if ('ignored' in result) return ok(c, { received: true, ignored: true });
    return ok(c, { received: true, duplicate: result.duplicate });
  })
  .post('/webhooks/:provider/:orgId', async (c) => {
    const provider = c.req.param('provider');
    const orgId = c.req.param('orgId');
    if (!isConnectorProvider(provider)) return fail(c, 404, 'not_found', 'Unknown provider.');
    const adapter = connectionAdapter(
      await openWebhookConnection(c.env, provider, orgId),
      c.req.url,
    );
    if (!adapter) return fail(c, 401, 'invalid_signature', 'Signature check failed.');

    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    const unmodeled = offerToExtensions(c.env, provider, orgId, waitUntilOf(c));
    const result = await ingestWebhook(c.env, adapter, c.req.raw.headers, rawBody, {
      organizationId: orgId,
      afterStore: afterStoreOf(c.env, provider, orgId, waitUntilOf(c)),
      ...(unmodeled ? { unmodeled } : {}),
    });
    if (result.status === 401) return fail(c, 401, 'invalid_signature', 'Signature check failed.');
    if (result.status === 400) return fail(c, 400, 'invalid_payload', 'Unrecognized payload.');
    if ('ignored' in result) return ok(c, { received: true, ignored: true });
    return ok(c, { received: true, duplicate: result.duplicate });
  });
