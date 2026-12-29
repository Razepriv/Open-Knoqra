import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { MESSAGING_CHANNELS, type MessagingChannel } from '@knoqra/core';
import { contact, conversation, message, type Tx, withTenant } from '@knoqra/db';
import { eq, inArray, sql } from 'drizzle-orm';
import type { AppEnv } from '../lib/context';
import { decodeTimelineCursor, encodeTimelineCursor } from '../lib/cursor';
import { errorResponse, fail, ok, okEnvelope } from '../lib/envelope';
import { safeText } from '../lib/schemas';

/** A trigram needs three characters: a shorter term would read every message of the workspace. */
export const MIN_SEARCH_LENGTH = 3;
const MAX_SEARCH_LENGTH = 100;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const MAX_CURSOR_LENGTH = 1024;
/** Characters of the body shown around the first match. */
const SNIPPET_LENGTH = 160;
/**
 * The longest a search may take. A word whose letters are common but which no message holds can
 * make the database read the workspace's messages one by one; past this it stops and says so.
 */
export const SEARCH_TIMEOUT_MS = 5000;

const KEY_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

const SearchQuery = z.object({
  q: safeText({ min: MIN_SEARCH_LENGTH, max: MAX_SEARCH_LENGTH }),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: z.string().max(MAX_CURSOR_LENGTH).optional(),
});

const MessageHitSchema = z
  .object({
    messageId: z.string(),
    conversationId: z.string(),
    channel: z.enum(MESSAGING_CHANNELS),
    direction: z.enum(['inbound', 'outbound']),
    occurredAt: z.iso.datetime(),
    /** Up to 160 characters of the body around its first match, with … where it was cut. */
    snippet: z.string(),
    /** Where the match sits in `snippet` (UTF-16 offsets), or null when it can't be placed. */
    match: z.object({ start: z.number().int(), length: z.number().int() }).nullable(),
    contact: z.object({
      id: z.string(),
      displayName: z.string(),
      phone: z.string(),
      company: z.string().nullable(),
    }),
  })
  .openapi('MessageSearchHit');

const MessageSearchPageSchema = z
  .object({ items: z.array(MessageHitSchema), nextCursor: z.string().nullable() })
  .openapi('MessageSearchPage');
export type MessageSearchHit = z.infer<typeof MessageHitSchema>;

const searchRoute = createRoute({
  method: 'get',
  path: '/api/v1/search/messages',
  tags: ['conversations'],
  summary:
    'Messages of the active organization whose text holds the words searched for, newest first',
  description:
    'A case-insensitive substring of the message text (SMS and WhatsApp, both ways), at least 3 characters. Internal notes are not searched. Each hit names its conversation and contact.',
  security: [{ session: [] }],
  request: { query: SearchQuery },
  responses: {
    200: {
      description: 'Matching messages',
      content: { 'application/json': { schema: okEnvelope(MessageSearchPageSchema) } },
    },
    400: errorResponse('Fewer than 3 characters, an unsafe character or an invalid cursor'),
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization'),
    429: errorResponse('Too many searches'),
    503: errorResponse('The search took too long'),
  },
});

/**
 * Up to SNIPPET_LENGTH characters of the body around the first case-insensitive match, and where
 * the match sits in it. The match is placed only when lower-casing keeps the body's length (it does
 * for almost every text), so its offsets are the body's own; otherwise the snippet is the start.
 */
export function snippetOf(
  body: string,
  term: string,
): { snippet: string; match: { start: number; length: number } | null } {
  const lower = body.toLowerCase();
  const needle = term.toLowerCase();
  const at = lower.length === body.length ? lower.indexOf(needle) : -1;
  if (at < 0) {
    const cut = body.length > SNIPPET_LENGTH;
    return { snippet: cut ? `${body.slice(0, SNIPPET_LENGTH - 1)}…` : body, match: null };
  }
  const length = Math.min(needle.length, SNIPPET_LENGTH);
  // Some context before the match, more after it, as a reader expects.
  const lead = Math.max(0, Math.min(at, Math.floor((SNIPPET_LENGTH - length) / 3)));
  let from = at - lead;
  let to = Math.min(body.length, from + SNIPPET_LENGTH);
  from = Math.max(0, Math.min(from, to - SNIPPET_LENGTH));
  // Never split a surrogate pair at either end.
  if (from > 0 && /[\uDC00-\uDFFF]/.test(body.charAt(from))) from -= 1;
  if (to < body.length && /[\uD800-\uDBFF]/.test(body.charAt(to - 1))) to -= 1;
  const head = from > 0 ? '…' : '';
  const tail = to < body.length ? '…' : '';
  return {
    snippet: `${head}${body.slice(from, to)}${tail}`,
    match: { start: head.length + at - from, length },
  };
}

interface HitRow extends Record<string, unknown> {
  id: string;
  key: string;
}

/** The page's message ids, newest first, through knoqra_search_messages (sql/rls.sql). */
async function searchIds(
  tx: Tx,
  term: string,
  limit: number,
  cursor: { occurredAt: string; id: string } | undefined,
): Promise<HitRow[]> {
  await tx.execute(sql`select set_config('statement_timeout', ${String(SEARCH_TIMEOUT_MS)}, true)`);
  const result = await tx.execute<HitRow>(sql`
    select s.id, to_char(s.occurred_at at time zone 'UTC', ${sql.raw(KEY_FORMAT)}) as key
    from public.knoqra_search_messages(
      ${term},
      ${cursor ? cursor.occurredAt : null}::timestamptz,
      ${cursor ? cursor.id : null}::text,
      ${limit + 1}
    ) s`);
  return result.rows;
}

/** Postgres stopped the search at its statement timeout (SQLSTATE 57014, query_canceled). */
export function timedOut(error: unknown): boolean {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '57014') return true;
  }
  return false;
}

export const messageSearch = new OpenAPIHono<AppEnv>().openapi(searchRoute, async (c) => {
  const { db, tenant } = c.var;
  const query = c.req.valid('query');
  let cursor: { occurredAt: string; id: string } | undefined;
  if (query.cursor !== undefined) {
    const decoded = decodeTimelineCursor(query.cursor);
    if (!decoded.ok) return fail(c, 400, 'validation_error', 'Invalid cursor');
    cursor = decoded.value;
  }
  let page: { rows: HitRow[]; hits: MessageSearchHit[] };
  try {
    page = await withTenant(db, tenant.orgId, async (tx) => {
      const rows = await searchIds(tx, query.q, query.limit, cursor);
      const ids = rows.slice(0, query.limit).map((r) => r.id);
      if (ids.length === 0) return { rows, hits: [] };
      // The rows themselves are read through row-level security, like every other read.
      const found = await tx
        .select({
          id: message.id,
          conversationId: message.conversationId,
          channel: message.channel,
          direction: message.direction,
          body: message.body,
          occurredAt: message.occurredAt,
          contactId: contact.id,
          displayName: contact.displayName,
          phone: contact.phoneE164,
          company: contact.company,
        })
        .from(message)
        .innerJoin(conversation, eq(conversation.id, message.conversationId))
        .innerJoin(contact, eq(contact.id, conversation.contactId))
        .where(inArray(message.id, ids));
      const byId = new Map(found.map((row) => [row.id, row] as const));
      const hits = ids.flatMap((id): MessageSearchHit[] => {
        const row = byId.get(id);
        if (!row) return [];
        return [
          {
            messageId: row.id,
            conversationId: row.conversationId,
            channel: row.channel as MessagingChannel,
            direction: row.direction,
            occurredAt: row.occurredAt.toISOString(),
            ...snippetOf(row.body, query.q),
            contact: {
              id: row.contactId,
              displayName: row.displayName,
              phone: row.phone,
              company: row.company,
            },
          },
        ];
      });
      return { rows, hits };
    });
  } catch (error) {
    if (!timedOut(error)) throw error;
    return fail(
      c,
      503,
      'search_timeout',
      'The search took too long. Try more words, or words fewer messages share.',
    );
  }
  const last = page.rows.slice(0, query.limit).at(-1);
  return ok(
    c,
    {
      items: page.hits,
      nextCursor:
        page.rows.length > query.limit && last
          ? encodeTimelineCursor({ occurredAt: last.key, id: last.id })
          : null,
    },
    200,
  );
});
