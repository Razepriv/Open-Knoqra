import { conversation, type Tx, timelineEvent, withTenant } from '@knoqra/db';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { insertMessage } from '../src/messaging/store';
import { snippetOf, timedOut } from '../src/routes/message-search';
import { get, post, withAdminDb, withAppDb } from './helpers';
import {
  consentedThread,
  data,
  type MessagingOrg,
  type MessagingThread,
  sandboxOrg,
  tenantTx,
} from './messaging-helpers';

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };
type Hit = {
  messageId: string;
  conversationId: string;
  channel: string;
  direction: string;
  occurredAt: string;
  snippet: string;
  match: { start: number; length: number } | null;
  contact: { id: string; displayName: string; phone: string; company: string | null };
};
type Page = { items: Hit[]; nextCursor: string | null };

const search = async (org: MessagingOrg, q: string, extra = '') =>
  get(`/api/v1/search/messages?q=${encodeURIComponent(q)}${extra}`, org.cookie);
const hitsOf = async (org: MessagingOrg, q: string, extra = '') =>
  data<Page>(await search(org, q, extra));

/** A message in the thread, `secondsAgo` before now (newest first is the order searched). */
async function say(
  org: MessagingOrg,
  t: MessagingThread,
  body: string,
  secondsAgo: number,
  direction: 'inbound' | 'outbound' = 'inbound',
) {
  return tenantTx(org, async (tx: Tx) => {
    const [conv] = await tx
      .select()
      .from(conversation)
      .where(eq(conversation.id, t.conversationId));
    if (!conv) throw new Error('no conversation');
    return insertMessage(tx, {
      orgId: org.orgId,
      conversation: conv,
      direction,
      body,
      status: direction === 'inbound' ? 'received' : 'sent',
      provider: 'fake',
      providerMessageId: `pm_${crypto.randomUUID().replaceAll('-', '')}`,
      occurredAt: new Date(Date.now() - secondsAgo * 1000),
    });
  });
}

let orgA: MessagingOrg;
let orgB: MessagingOrg;
let threadA: MessagingThread;
let waA: MessagingThread;
let threadB: MessagingThread;

beforeAll(async () => {
  orgA = await sandboxOrg('msearch-a');
  orgB = await sandboxOrg('msearch-b');
  threadA = await consentedThread(orgA, 'sms');
  waA = await consentedThread(orgA, 'whatsapp');
  threadB = await consentedThread(orgB, 'sms');
});

describe('GET /api/v1/search/messages', () => {
  it('finds older message text, case-insensitively, newest first, with its thread and contact', async () => {
    const older = await say(orgA, threadA, 'Your INVOICE 7781 is attached.', 3600);
    const newer = await say(orgA, waA, 'Did the invoice arrive?', 60, 'outbound');
    await say(orgA, threadA, 'Nothing to see here.', 30);
    const page = await hitsOf(orgA, 'invoice');
    expect(page.items.map((h) => h.messageId)).toEqual([newer.id, older.id]);
    expect(page.nextCursor).toBeNull();
    const [first, second] = page.items;
    expect(first).toMatchObject({
      conversationId: waA.conversationId,
      channel: 'whatsapp',
      direction: 'outbound',
      snippet: 'Did the invoice arrive?',
      match: { start: 8, length: 7 },
      contact: { displayName: 'Sam Rivera', phone: waA.phone },
    });
    expect(second).toMatchObject({
      conversationId: threadA.conversationId,
      channel: 'sms',
      direction: 'inbound',
      snippet: 'Your INVOICE 7781 is attached.',
      match: { start: 5, length: 7 },
    });
    expect(second?.occurredAt).toBe(older.occurredAt.toISOString());
    // A number in the text is found as text.
    expect((await hitsOf(orgA, '7781')).items.map((h) => h.messageId)).toEqual([older.id]);
  });

  it('never finds another workspace’s messages', async () => {
    const theirs = await say(orgB, threadB, 'Kumquat order for workspace B', 10);
    const ours = await say(orgA, threadA, 'Kumquat order for workspace A', 20);
    expect((await hitsOf(orgA, 'kumquat')).items.map((h) => h.messageId)).toEqual([ours.id]);
    expect((await hitsOf(orgB, 'kumquat')).items.map((h) => h.messageId)).toEqual([theirs.id]);
  });

  it('finds nothing outside a tenant transaction, nor with an empty workspace setting', async () => {
    await say(orgA, threadA, 'Grapefruit delivery', 5);
    const viaFunction = (orgId: string | null) =>
      withAppDb(async (db) =>
        orgId === null
          ? (
              await db.execute(
                sql`select id from public.knoqra_search_messages('grapefruit', null, null, 10)`,
              )
            ).rows
          : withTenant(db, orgId, async (tx) => {
              await tx.execute(sql`select set_config('app.org_id', '', true)`);
              return (
                await tx.execute(
                  sql`select id from public.knoqra_search_messages('grapefruit', null, null, 10)`,
                )
              ).rows;
            }),
      );
    expect(await viaFunction(null)).toEqual([]);
    expect(await viaFunction(orgA.orgId)).toEqual([]);
    const inTenant = await tenantTx(
      orgA,
      async (tx) =>
        (
          await tx.execute(
            sql`select id from public.knoqra_search_messages('grapefruit', null, null, 10)`,
          )
        ).rows,
    );
    expect(inTenant).toHaveLength(1);
  });

  it('pages with a cursor, with no message twice', async () => {
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push((await say(orgA, threadA, `Papaya crate ${i}`, 500 + i)).id);
    }
    const first = await hitsOf(orgA, 'papaya', '&limit=2');
    expect(first.items.map((h) => h.messageId)).toEqual(ids.slice(0, 2));
    expect(first.nextCursor).not.toBeNull();
    const second = await hitsOf(
      orgA,
      'papaya',
      `&limit=2&cursor=${encodeURIComponent(first.nextCursor as string)}`,
    );
    expect(second.items.map((h) => h.messageId)).toEqual(ids.slice(2, 4));
    const third = await hitsOf(
      orgA,
      'papaya',
      `&limit=2&cursor=${encodeURIComponent(second.nextCursor as string)}`,
    );
    expect(third.items.map((h) => h.messageId)).toEqual(ids.slice(4));
    expect(third.nextCursor).toBeNull();
  });

  it('pages through messages that share one moment', async () => {
    const at = new Date(Date.now() - 900_000);
    const rows = await tenantTx(orgA, async (tx) => {
      const [conv] = await tx
        .select()
        .from(conversation)
        .where(eq(conversation.id, threadA.conversationId));
      if (!conv) throw new Error('no conversation');
      const made = [];
      for (let i = 0; i < 3; i += 1) {
        made.push(
          await insertMessage(tx, {
            orgId: orgA.orgId,
            conversation: conv,
            direction: 'inbound',
            body: `Quince same second ${i}`,
            status: 'received',
            provider: 'fake',
            providerMessageId: `pm_${crypto.randomUUID().replaceAll('-', '')}`,
            occurredAt: at,
          }),
        );
      }
      return made;
    });
    const seen: string[] = [];
    let cursor = '';
    for (let n = 0; n < 4; n += 1) {
      const page = await hitsOf(orgA, 'quince', `&limit=1${cursor}`);
      seen.push(...page.items.map((h) => h.messageId));
      if (!page.nextCursor) break;
      cursor = `&cursor=${encodeURIComponent(page.nextCursor)}`;
    }
    expect([...seen].sort()).toEqual(rows.map((r) => r.id).sort());
  });

  it('takes %, _ and \\ in the words literally', async () => {
    const percent = await say(orgA, threadA, 'Take 50% off today', 40);
    await say(orgA, threadA, 'Take 500 off today', 41);
    const under = await say(orgA, threadA, 'Code ab_cd works', 42);
    await say(orgA, threadA, 'Code abxcd works', 43);
    const slash = await say(orgA, threadA, 'Path a\\b\\c here', 44);
    expect((await hitsOf(orgA, '50%')).items.map((h) => h.messageId)).toEqual([percent.id]);
    expect((await hitsOf(orgA, 'ab_cd')).items.map((h) => h.messageId)).toEqual([under.id]);
    expect((await hitsOf(orgA, 'a\\b\\c')).items.map((h) => h.messageId)).toEqual([slash.id]);
  });

  it('never searches internal notes or a call transcript entry’s text', async () => {
    const note = await post(`/api/v1/conversations/${threadA.conversationId}/notes`, orgA.cookie, {
      body: 'Persimmon is an internal note',
    });
    expect(note.status).toBe(201);
    await withAdminDb((db) =>
      db.insert(timelineEvent).values({
        organizationId: orgA.orgId,
        contactId: threadA.contactId,
        kind: 'call',
        title: 'Call transcript',
        body: 'Persimmon was said on the call',
        source: 'system',
        refType: 'call_transcript',
        refId: `tr_${crypto.randomUUID()}`,
        occurredAt: new Date(),
      }),
    );
    expect((await hitsOf(orgA, 'persimmon')).items).toEqual([]);
  });

  it('refuses fewer than 3 characters and a broken cursor', async () => {
    for (const q of ['ab', '  ab  ', '']) {
      const r = await search(orgA, q);
      expect(r.status).toBe(400);
      expect(((await r.json()) as Envelope<unknown>).error?.code).toBe('validation_error');
    }
    const r = await search(orgA, 'invoice', '&cursor=not-a-cursor');
    expect(r.status).toBe(400);
  });

  it('needs a session', async () => {
    const r = await get('/api/v1/search/messages?q=invoice', '');
    expect(r.status).toBe(401);
  });
});

describe('a search that takes too long', () => {
  const FN = 'public.knoqra_search_messages(text, timestamptz, text, integer)';
  /** Only this term is slowed, so searches from other test files running meanwhile are not. */
  const PROBE = 'slow-search-probe';

  it('stops at the statement timeout and answers 503 search_timeout', async () => {
    const original = await withAdminDb(async (db) => {
      const result = await db.execute<{ def: string }>(
        sql`select pg_get_functiondef(${FN}::regprocedure) as def`,
      );
      return result.rows[0]?.def ?? '';
    });
    expect(original).toMatch(/BEGIN/);
    // The same function, sleeping far past the route's timeout for the probe term.
    const slowed = original.replace(
      'BEGIN',
      `BEGIN\n  IF term = '${PROBE}' THEN PERFORM pg_sleep(30); END IF;`,
    );
    await withAdminDb((db) => db.execute(sql.raw(slowed)));
    try {
      const started = Date.now();
      const res = await search(orgA, PROBE);
      expect(res.status).toBe(503);
      const body = (await res.json()) as Envelope<Page>;
      expect(body.error?.code).toBe('search_timeout');
      expect(body.error?.message).toBe(
        'The search took too long. Try more words, or words fewer messages share.',
      );
      // Stopped by the 5 second timeout, not by the 30 second sleep.
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      await withAdminDb((db) => db.execute(sql.raw(original)));
    }
  }, 60_000);
});

describe('snippetOf', () => {
  it('keeps a short body whole and places the match', () => {
    expect(snippetOf('See you at Noon', 'noon')).toEqual({
      snippet: 'See you at Noon',
      match: { start: 11, length: 4 },
    });
  });

  it('cuts a long body around the match, with … where it was cut', () => {
    const body = `${'a'.repeat(300)} needle ${'b'.repeat(300)}`;
    const { snippet, match } = snippetOf(body, 'NEEDLE');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual(162);
    expect(match).not.toBeNull();
    expect(snippet.slice(match?.start, (match?.start ?? 0) + (match?.length ?? 0))).toBe('needle');
  });

  it('starts at the body’s start for a match near it, and ends there for one near the end', () => {
    const early = snippetOf(`x needle ${'c'.repeat(400)}`, 'needle');
    expect(early.snippet.startsWith('x needle')).toBe(true);
    expect(early.match?.start).toBe(2);
    const late = snippetOf(`${'c'.repeat(400)} needle`, 'needle');
    expect(late.snippet.endsWith(' needle')).toBe(true);
    expect(late.snippet.slice(late.match?.start)).toBe('needle');
  });

  it('places no match where lower case changes the length, and never splits an emoji', () => {
    expect(snippetOf('İstanbul trip', 'trip').match).toBeNull();
    const emoji = '😀'.repeat(200);
    const { snippet } = snippetOf(`${emoji}needle${emoji}`, 'needle');
    expect(snippet.replaceAll('…', '')).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  });
});

describe('timedOut', () => {
  it('reads Postgres’s statement timeout, also wrapped in a cause, and nothing else', () => {
    expect(timedOut({ code: '57014' })).toBe(true);
    expect(timedOut(new Error('query failed', { cause: { code: '57014' } }))).toBe(true);
    expect(timedOut({ code: '40P01' })).toBe(false);
    expect(timedOut(new Error('boom'))).toBe(false);
    expect(timedOut(null)).toBe(false);
  });
});
