import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  contact,
  contactPermissionEvent,
  type DialSessionItemRow,
  type DialSessionRow,
  dialSession,
  dialSessionItem,
  type Tx,
  withTenant,
} from '@knoqra/db';
import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { CONTACT_ID_PATTERN } from '../lib/contact-access';
import type { AppEnv } from '../lib/context';
import { errorResponse, fail, ok, okEnvelope } from '../lib/envelope';
import { safeText } from '../lib/schemas';
import { loadCallQueue } from '../services/call-queue';
import { DIAL_ITEM_ID_PATTERN } from '../services/dial-items';

/**
 * Power dialer sessions. A session is an ordered list of contacts one person works through, call
 * after call, from the Desk. An AI agent the person connected may prepare, extend and cancel a
 * session (scope `dialer:write`), but cannot run it: starting, advancing and finishing need the
 * person's own signed-in session, and each call is placed by their browser through `POST
 * /api/v1/calls`, with its consent and spend checks and the edition's call guard, when one is on.
 * Nothing here dials.
 */

const MAX_SESSION_CONTACTS = 200;
/** Sessions a person may have open at once: keeps an over-eager agent from piling them up. */
const MAX_OPEN_SESSIONS = 20;
const DIAL_SESSION_ID = /^ds_[0-9a-f]{32}$/;
const BLOCKED_CONSENT = ['revoked', 'opted_out', 'do_not_contact'] as const;

const ContactRef = z
  .object({
    id: z.string(),
    displayName: z.string(),
    company: z.string().nullable(),
    phoneE164: z.string(),
    timezone: z.string().nullable(),
    tags: z.array(z.string()),
  })
  .openapi('DialContact');

const ItemSchema = z
  .object({
    id: z.string(),
    position: z.number().int(),
    status: z.enum(['pending', 'calling', 'done', 'skipped']),
    callId: z.string().nullable(),
    note: z.string().nullable(),
    contact: ContactRef,
  })
  .openapi('DialSessionItem');

const SessionSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.enum(['ready', 'running', 'done', 'cancelled']),
    source: z.enum(['desk', 'agent']),
    createdAt: z.iso.datetime(),
    startedAt: z.iso.datetime().nullable(),
    finishedAt: z.iso.datetime().nullable(),
    counts: z.object({
      total: z.number().int(),
      pending: z.number().int(),
      calling: z.number().int(),
      done: z.number().int(),
      skipped: z.number().int(),
    }),
    items: z.array(ItemSchema).optional(),
  })
  .openapi('DialSession');

const SessionListSchema = z.object({ items: z.array(SessionSchema) }).openapi('DialSessionList');

const CreateBody = z
  .object({
    name: safeText({ min: 1, max: 120 }).optional(),
    contactIds: z
      .array(z.string().regex(CONTACT_ID_PATTERN))
      .min(1)
      .max(MAX_SESSION_CONTACTS)
      .optional(),
    fromQueue: z.object({ limit: z.number().int().min(1).max(MAX_SESSION_CONTACTS) }).optional(),
  })
  .refine((b) => (b.contactIds ? 1 : 0) + (b.fromQueue ? 1 : 0) === 1, {
    message: 'Give contactIds or fromQueue, not both.',
  })
  .openapi('CreateDialSession');

const AddItemsBody = z
  .object({
    contactIds: z.array(z.string().regex(CONTACT_ID_PATTERN)).min(1).max(MAX_SESSION_CONTACTS),
  })
  .openapi('AddDialSessionItems');

const CompleteBody = z
  .object({
    status: z.enum(['done', 'skipped']),
    /** The call being reported: it must be the one the server recorded for this item. */
    callId: z.string().min(1).max(64).optional(),
    note: safeText({ max: 200 }).optional(),
  })
  .openapi('CompleteDialItem');

const SessionParam = z.object({
  id: z
    .string()
    .regex(DIAL_SESSION_ID)
    .openapi({ param: { name: 'id', in: 'path' } }),
});
const ItemParam = z.object({
  id: z
    .string()
    .regex(DIAL_SESSION_ID)
    .openapi({ param: { name: 'id', in: 'path' } }),
  itemId: z
    .string()
    .regex(DIAL_ITEM_ID_PATTERN)
    .openapi({ param: { name: 'itemId', in: 'path' } }),
});

const security = [{ session: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });

const common = {
  401: errorResponse('No valid session or token'),
  403: errorResponse('Not allowed'),
  404: errorResponse('No such session'),
  409: errorResponse('The session is not in a state that allows this'),
};

const createRouteDef = createRoute({
  method: 'post',
  path: '/api/v1/dial-sessions',
  tags: ['dialer'],
  summary: 'Prepare a power dialer session from contacts or from the call queue',
  security,
  request: { body: { required: true, content: json(CreateBody) } },
  responses: {
    201: { description: 'The session', content: json(okEnvelope(SessionSchema)) },
    400: errorResponse('Invalid body, or no contact can be called'),
    ...common,
  },
});
const listRouteDef = createRoute({
  method: 'get',
  path: '/api/v1/dial-sessions',
  tags: ['dialer'],
  summary: 'Your recent power dialer sessions',
  security,
  responses: {
    200: { description: 'Sessions, newest first', content: json(okEnvelope(SessionListSchema)) },
    ...common,
  },
});
const getRouteDef = createRoute({
  method: 'get',
  path: '/api/v1/dial-sessions/{id}',
  tags: ['dialer'],
  summary: 'One session with its contacts in call order',
  security,
  request: { params: SessionParam },
  responses: {
    200: { description: 'The session', content: json(okEnvelope(SessionSchema)) },
    ...common,
  },
});
const addItemsRouteDef = createRoute({
  method: 'post',
  path: '/api/v1/dial-sessions/{id}/items',
  tags: ['dialer'],
  summary: 'Add contacts to the end of a session',
  security,
  request: { params: SessionParam, body: { required: true, content: json(AddItemsBody) } },
  responses: {
    200: { description: 'The session', content: json(okEnvelope(SessionSchema)) },
    ...common,
  },
});
const cancelRouteDef = createRoute({
  method: 'post',
  path: '/api/v1/dial-sessions/{id}/cancel',
  tags: ['dialer'],
  summary: 'Cancel a session',
  security,
  request: { params: SessionParam },
  responses: {
    200: { description: 'The session', content: json(okEnvelope(SessionSchema)) },
    ...common,
  },
});
const startRouteDef = createRoute({
  method: 'post',
  path: '/api/v1/dial-sessions/{id}/start',
  tags: ['dialer'],
  summary: 'Start running a session (Desk only)',
  security,
  request: { params: SessionParam },
  responses: {
    200: { description: 'The session', content: json(okEnvelope(SessionSchema)) },
    ...common,
  },
});
const NextSchema = z
  .object({ item: ItemSchema.nullable(), session: SessionSchema })
  .openapi('DialNext');
const nextRouteDef = createRoute({
  method: 'post',
  path: '/api/v1/dial-sessions/{id}/next',
  tags: ['dialer'],
  summary: 'Take the next contact to call, or the one still in progress (Desk only)',
  security,
  request: { params: SessionParam },
  responses: {
    200: {
      description: 'The contact to call, or null when the list is finished',
      content: json(okEnvelope(NextSchema)),
    },
    ...common,
  },
});
const completeRouteDef = createRoute({
  method: 'post',
  path: '/api/v1/dial-sessions/{id}/items/{itemId}/complete',
  tags: ['dialer'],
  summary: 'Mark the contact in progress as called or skipped (Desk only)',
  security,
  request: { params: ItemParam, body: { required: true, content: json(CompleteBody) } },
  responses: {
    200: { description: 'The session', content: json(okEnvelope(SessionSchema)) },
    ...common,
  },
});

type ContactRow = {
  id: string;
  displayName: string;
  company: string | null;
  phoneE164: string;
  timezone: string | null;
  tags: string[];
};

const contactColumns = {
  id: contact.id,
  displayName: contact.displayName,
  company: contact.company,
  phoneE164: contact.phoneE164,
  timezone: contact.timezone,
  tags: contact.tags,
};

function toItemJson(row: DialSessionItemRow, c: ContactRow) {
  return {
    id: row.id,
    position: row.position,
    status: row.status,
    callId: row.callId,
    note: row.note,
    contact: { ...c, tags: [...c.tags] },
  };
}

async function loadSession(
  tx: Tx,
  row: DialSessionRow,
  withItems: boolean,
): Promise<z.infer<typeof SessionSchema>> {
  const items = await tx
    .select({ item: dialSessionItem, contact: contactColumns })
    .from(dialSessionItem)
    .innerJoin(contact, eq(contact.id, dialSessionItem.contactId))
    .where(eq(dialSessionItem.sessionId, row.id))
    .orderBy(asc(dialSessionItem.position));
  const count = (status: DialSessionItemRow['status']) =>
    items.filter((i) => i.item.status === status).length;
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    counts: {
      total: items.length,
      pending: count('pending'),
      calling: count('calling'),
      done: count('done'),
      skipped: count('skipped'),
    },
    ...(withItems ? { items: items.map((i) => toItemJson(i.item, i.contact)) } : {}),
  };
}

/** The caller's own session, locked for the change, or undefined. */
async function ownSession(tx: Tx, id: string, userId: string, lock: boolean) {
  const query = tx
    .select()
    .from(dialSession)
    .where(and(eq(dialSession.id, id), eq(dialSession.ownerUserId, userId)));
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

const notFound = (c: Parameters<typeof fail>[0]) =>
  fail(c, 404, 'not_found', 'Dial session not found.');

/** Contacts of the workspace that may be put on a list: active, not stopped, not a wrong number. */
async function callableContactIds(tx: Tx, requested: readonly string[]): Promise<string[]> {
  if (requested.length === 0) return [];
  const found = await tx
    .select({ id: contact.id })
    .from(contact)
    .where(
      and(
        inArray(contact.id, [...requested]),
        isNull(contact.archivedAt),
        isNull(contact.mergedIntoId),
      ),
    );
  const ids = found.map((f) => f.id);
  if (ids.length === 0) return [];
  const stopped = await tx
    .selectDistinctOn([contactPermissionEvent.contactId], {
      contactId: contactPermissionEvent.contactId,
      status: contactPermissionEvent.status,
    })
    .from(contactPermissionEvent)
    .where(
      and(
        inArray(contactPermissionEvent.contactId, ids),
        eq(contactPermissionEvent.channel, 'manual_call'),
      ),
    )
    .orderBy(
      contactPermissionEvent.contactId,
      desc(contactPermissionEvent.createdAt),
      desc(contactPermissionEvent.id),
    );
  const blocked = new Set(
    stopped
      .filter((s) => (BLOCKED_CONSENT as readonly string[]).includes(s.status))
      .map((s) => s.contactId),
  );
  const have = new Set(ids.filter((id) => !blocked.has(id)));
  // Keep the order the caller gave.
  return requested.filter((id, i) => have.has(id) && requested.indexOf(id) === i);
}

async function appendItems(
  tx: Tx,
  orgId: string,
  sessionId: string,
  contactIds: readonly string[],
) {
  const existing = await tx
    .select({ contactId: dialSessionItem.contactId, position: dialSessionItem.position })
    .from(dialSessionItem)
    .where(eq(dialSessionItem.sessionId, sessionId));
  const have = new Set(existing.map((e) => e.contactId));
  let position = existing.reduce((max, e) => Math.max(max, e.position), 0);
  const fresh = contactIds.filter((id) => !have.has(id));
  if (fresh.length > 0) {
    await tx.insert(dialSessionItem).values(
      fresh.map((contactId) => ({
        organizationId: orgId,
        sessionId,
        contactId,
        position: ++position,
      })),
    );
  }
  return fresh.length;
}

export const dialSessions = new OpenAPIHono<AppEnv>()
  .openapi(createRouteDef, async (c) => {
    const { db, tenant, agent } = c.var;
    const body = c.req.valid('json');
    const result = await withTenant(db, tenant.orgId, async (tx) => {
      const [{ open } = { open: 0 }] = await tx
        .select({ open: sql<number>`count(*)`.mapWith(Number) })
        .from(dialSession)
        .where(
          and(
            eq(dialSession.ownerUserId, tenant.userId),
            notInArray(dialSession.status, ['done', 'cancelled']),
          ),
        );
      if (open >= MAX_OPEN_SESSIONS) return { kind: 'too_many' as const };

      const requested = body.contactIds
        ? body.contactIds
        : (
            await loadCallQueue(
              tx,
              { orgId: tenant.orgId, userId: tenant.userId },
              { limit: body.fromQueue?.limit ?? 25, includeClosed: false, fallbackZone: null },
            )
          ).items.map((i) => i.contactId);
      const ids = await callableContactIds(tx, requested);
      if (ids.length === 0) return { kind: 'empty' as const };

      const [row] = await tx
        .insert(dialSession)
        .values({
          organizationId: tenant.orgId,
          ownerUserId: tenant.userId,
          name: body.name ?? (body.fromQueue ? 'Call queue' : 'Call list'),
          source: agent ? 'agent' : 'desk',
          agentClientId: agent?.clientId ?? null,
        })
        .returning();
      if (!row) throw new Error('dial session insert returned no row');
      await appendItems(tx, tenant.orgId, row.id, ids);
      return {
        kind: 'ok' as const,
        session: await loadSession(tx, row, true),
        left: requested.length - ids.length,
      };
    });
    if (result.kind === 'too_many') {
      return fail(c, 409, 'invalid_state', 'Finish or cancel some open sessions first.');
    }
    if (result.kind === 'empty') {
      return fail(c, 400, 'validation_error', 'None of those contacts can be called.');
    }
    return ok(c, result.session, 201);
  })
  .openapi(listRouteDef, async (c) => {
    const { db, tenant } = c.var;
    const items = await withTenant(db, tenant.orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(dialSession)
        .where(eq(dialSession.ownerUserId, tenant.userId))
        .orderBy(desc(dialSession.createdAt), desc(dialSession.id))
        .limit(20);
      return Promise.all(rows.map((row) => loadSession(tx, row, false)));
    });
    return ok(c, { items }, 200);
  })
  .openapi(getRouteDef, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    const session = await withTenant(db, tenant.orgId, async (tx) => {
      const row = await ownSession(tx, id, tenant.userId, false);
      return row ? loadSession(tx, row, true) : null;
    });
    return session ? ok(c, session, 200) : notFound(c);
  })
  .openapi(addItemsRouteDef, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    const { contactIds } = c.req.valid('json');
    const result = await withTenant(db, tenant.orgId, async (tx) => {
      const row = await ownSession(tx, id, tenant.userId, true);
      if (!row) return { kind: 'missing' as const };
      if (row.status === 'done' || row.status === 'cancelled') return { kind: 'closed' as const };
      const ids = await callableContactIds(tx, contactIds);
      const total = await tx
        .select({ n: sql<number>`count(*)`.mapWith(Number) })
        .from(dialSessionItem)
        .where(eq(dialSessionItem.sessionId, id));
      if ((total[0]?.n ?? 0) + ids.length > MAX_SESSION_CONTACTS * 5)
        return { kind: 'full' as const };
      await appendItems(tx, tenant.orgId, id, ids);
      return { kind: 'ok' as const, session: await loadSession(tx, row, true) };
    });
    if (result.kind === 'missing') return notFound(c);
    if (result.kind === 'closed') return fail(c, 409, 'invalid_state', 'This session is finished.');
    if (result.kind === 'full') return fail(c, 409, 'invalid_state', 'This session is full.');
    return ok(c, result.session, 200);
  })
  .openapi(cancelRouteDef, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    const result = await withTenant(db, tenant.orgId, async (tx) => {
      const row = await ownSession(tx, id, tenant.userId, true);
      if (!row) return null;
      if (row.status === 'done' || row.status === 'cancelled') return loadSession(tx, row, true);
      // A call already placed keeps its item; the rest will not be called.
      await tx
        .update(dialSessionItem)
        .set({ status: 'skipped', note: 'Session cancelled' })
        .where(and(eq(dialSessionItem.sessionId, id), eq(dialSessionItem.status, 'pending')));
      const [updated] = await tx
        .update(dialSession)
        .set({ status: 'cancelled', finishedAt: new Date() })
        .where(eq(dialSession.id, id))
        .returning();
      return updated ? loadSession(tx, updated, true) : null;
    });
    return result ? ok(c, result, 200) : notFound(c);
  })
  .openapi(startRouteDef, async (c) => {
    const { db, tenant, agent } = c.var;
    if (agent) return fail(c, 403, 'forbidden', 'Only you can run a session, from KNOQRA.');
    const { id } = c.req.valid('param');
    const result = await withTenant(db, tenant.orgId, async (tx) => {
      const row = await ownSession(tx, id, tenant.userId, true);
      if (!row) return { kind: 'missing' as const };
      if (row.status === 'done' || row.status === 'cancelled') return { kind: 'closed' as const };
      const [updated] =
        row.status === 'ready'
          ? await tx
              .update(dialSession)
              .set({ status: 'running', startedAt: new Date() })
              .where(eq(dialSession.id, id))
              .returning()
          : [row];
      return { kind: 'ok' as const, session: await loadSession(tx, updated ?? row, true) };
    });
    if (result.kind === 'missing') return notFound(c);
    if (result.kind === 'closed') return fail(c, 409, 'invalid_state', 'This session is finished.');
    return ok(c, result.session, 200);
  })
  .openapi(nextRouteDef, async (c) => {
    const { db, tenant, agent } = c.var;
    if (agent) return fail(c, 403, 'forbidden', 'Only you can run a session, from KNOQRA.');
    const { id } = c.req.valid('param');
    const result = await withTenant(db, tenant.orgId, async (tx) => {
      const row = await ownSession(tx, id, tenant.userId, true);
      if (!row) return { kind: 'missing' as const };
      if (row.status === 'done' || row.status === 'cancelled') return { kind: 'closed' as const };
      // The contact still in progress comes back first, so a reload does not skip anyone.
      const open = await tx
        .select({ item: dialSessionItem, contact: contactColumns })
        .from(dialSessionItem)
        .innerJoin(contact, eq(contact.id, dialSessionItem.contactId))
        .where(
          and(
            eq(dialSessionItem.sessionId, id),
            inArray(dialSessionItem.status, ['calling', 'pending']),
          ),
        )
        .orderBy(
          sql`case ${dialSessionItem.status} when 'calling' then 0 else 1 end`,
          asc(dialSessionItem.position),
        )
        .limit(1);
      const next = open[0];
      if (!next) {
        const [done] = await tx
          .update(dialSession)
          .set({ status: 'done', finishedAt: new Date(), startedAt: row.startedAt ?? new Date() })
          .where(eq(dialSession.id, id))
          .returning();
        return {
          kind: 'ok' as const,
          item: null,
          session: await loadSession(tx, done ?? row, true),
        };
      }
      if (next.item.status === 'pending') {
        await tx
          .update(dialSessionItem)
          .set({ status: 'calling' })
          .where(eq(dialSessionItem.id, next.item.id));
      }
      const [running] =
        row.status === 'ready'
          ? await tx
              .update(dialSession)
              .set({ status: 'running', startedAt: new Date() })
              .where(eq(dialSession.id, id))
              .returning()
          : [row];
      return {
        kind: 'ok' as const,
        item: toItemJson({ ...next.item, status: 'calling' }, next.contact),
        session: await loadSession(tx, running ?? row, true),
      };
    });
    if (result.kind === 'missing') return notFound(c);
    if (result.kind === 'closed') return fail(c, 409, 'invalid_state', 'This session is finished.');
    return ok(c, { item: result.item, session: result.session }, 200);
  })
  .openapi(completeRouteDef, async (c) => {
    const { db, tenant, agent } = c.var;
    if (agent) return fail(c, 403, 'forbidden', 'Only you can run a session, from KNOQRA.');
    const { id, itemId } = c.req.valid('param');
    const body = c.req.valid('json');
    const result = await withTenant(db, tenant.orgId, async (tx) => {
      const row = await ownSession(tx, id, tenant.userId, true);
      if (!row) return { kind: 'missing' as const };
      const [item] = await tx
        .select()
        .from(dialSessionItem)
        .where(and(eq(dialSessionItem.id, itemId), eq(dialSessionItem.sessionId, id)))
        .for('update');
      if (!item) return { kind: 'missing' as const };
      if (item.status === 'done' || item.status === 'skipped') {
        // Reported twice (a retry): the first answer stands.
        return { kind: 'ok' as const, session: await loadSession(tx, row, true) };
      }
      // The item got its call when the call was placed (POST /calls, `dialItemId`): another
      // contact's call, or an earlier one, never finishes it.
      if (body.callId !== undefined && body.callId !== item.callId) {
        return { kind: 'other_call' as const };
      }
      await tx
        .update(dialSessionItem)
        .set({ status: body.status, note: body.note ?? null })
        .where(eq(dialSessionItem.id, itemId));
      return { kind: 'ok' as const, session: await loadSession(tx, row, true) };
    });
    if (result.kind === 'missing') return notFound(c);
    if (result.kind === 'other_call') {
      return fail(c, 409, 'invalid_state', 'That call was not placed for this contact.');
    }
    return ok(c, result.session, 200);
  });
