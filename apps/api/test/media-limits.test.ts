import { env } from 'cloudflare:workers';
import { conversation, type MessageAttachment, messageAttachment } from '@knoqra/db';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { runDraftSweep } from '../src/cron/jobs';
import type { Env } from '../src/env';
import { storageKey } from '../src/messaging/attachments';
import { MAX_DRAFT_BYTES, MAX_DRAFT_FILES, sweepOrgDrafts } from '../src/messaging/drafts';
import { insertMessage } from '../src/messaging/store';
import { api, post, withAppDb } from './helpers';
import {
  consentedThread,
  data,
  type Envelope,
  type MessagingOrg,
  type MessagingThread,
  sandboxOrg,
  tenantTx,
} from './messaging-helpers';

/*
 * The limits on WhatsApp file uploads (routes/media.ts): the streamed body is held to its
 * Content-Length, a workspace holds a bounded number of unsent files, and the cron sweep removes
 * unsent files after 24 hours (messaging/drafts.ts).
 */

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const MB = 1024 * 1024;
const workerEnv = env as unknown as Env;

function upload(org: MessagingOrg, conversationId: string, bytes: Uint8Array = PNG) {
  return api(`/api/v1/conversations/${conversationId}/attachments`, {
    method: 'POST',
    headers: {
      cookie: org.cookie,
      'content-type': 'image/png',
      'content-length': String(bytes.byteLength),
    },
    body: bytes,
  });
}

async function uploadIds(org: MessagingOrg, t: MessagingThread, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const r = await upload(org, t.conversationId);
    expect(r.status).toBe(201);
    ids.push((await data<{ id: string }>(r)).id);
  }
  return ids;
}

async function errorCode(r: Response): Promise<string | undefined> {
  return ((await r.json()) as Envelope<unknown>).error?.code;
}

/** Outbound draft rows written straight to the database (no stored file behind them). */
function insertDrafts(
  org: MessagingOrg,
  t: MessagingThread,
  rows: Partial<typeof messageAttachment.$inferInsert>[],
): Promise<string[]> {
  return tenantTx(org, async (tx) => {
    const inserted = await tx
      .insert(messageAttachment)
      .values(
        rows.map((row) => ({
          organizationId: org.orgId,
          conversationId: t.conversationId,
          direction: 'outbound' as const,
          kind: 'image' as const,
          mimeType: 'image/png',
          sizeBytes: 1,
          status: 'stored' as const,
          ...row,
        })),
      )
      .returning({ id: messageAttachment.id });
    return inserted.map((row) => row.id);
  });
}

/** An outbound message to hang a file on, as a send does. */
function sentMessage(org: MessagingOrg, t: MessagingThread): Promise<string> {
  return tenantTx(org, async (tx) => {
    const [conv] = await tx
      .select()
      .from(conversation)
      .where(eq(conversation.id, t.conversationId));
    if (!conv) throw new Error('no conversation');
    const sent = await insertMessage(tx, {
      orgId: org.orgId,
      conversation: conv,
      direction: 'outbound',
      body: 'The new part',
      status: 'sent',
      provider: 'fake',
      providerMessageId: `pm_${crypto.randomUUID().replaceAll('-', '')}`,
      occurredAt: new Date(),
      attachmentKind: 'image',
    });
    return sent.id;
  });
}

function setAttachment(
  org: MessagingOrg,
  id: string,
  values: Partial<Pick<MessageAttachment, 'status' | 'messageId' | 'createdAt'>>,
) {
  return tenantTx(org, (tx) =>
    tx.update(messageAttachment).set(values).where(eq(messageAttachment.id, id)),
  );
}

async function backdate(org: MessagingOrg, ids: string[]): Promise<void> {
  for (const id of ids) {
    await setAttachment(org, id, { createdAt: new Date(Date.now() - 25 * 3600_000) });
  }
}

async function attachmentRows(org: MessagingOrg, t: MessagingThread) {
  return tenantTx(org, (tx) =>
    tx
      .select({ id: messageAttachment.id, status: messageAttachment.status })
      .from(messageAttachment)
      .where(eq(messageAttachment.conversationId, t.conversationId)),
  );
}

const stored = async (orgId: string, id: string) =>
  (await env.MEDIA?.head(storageKey(orgId, id))) ?? null;

/** Through the app directly (no HTTP framing), so a body can disagree with its Content-Length. */
async function direct(path: string, init: RequestInit): Promise<Response> {
  const pending: Promise<unknown>[] = [];
  const executionCtx = {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  const response = await app.request(path, init, workerEnv, executionCtx);
  await Promise.allSettled(pending);
  return response;
}

describe('the uploaded body', () => {
  it('is refused with 413 when it runs past its Content-Length, and nothing is stored', async () => {
    const org = await sandboxOrg('upload-overrun');
    const t = await consentedThread(org, 'whatsapp');
    const r = await direct(`/api/v1/conversations/${t.conversationId}/attachments`, {
      method: 'POST',
      headers: {
        cookie: org.cookie,
        'content-type': 'image/png',
        'content-length': String(PNG.byteLength),
      },
      body: new Uint8Array(6 * MB),
    });
    expect(r.status).toBe(413);
    expect(await errorCode(r)).toBe('payload_too_large');
    const rows = await attachmentRows(org, t);
    expect(rows.map((row) => row.status)).toEqual(['failed']);
    expect(await stored(org.orgId, rows[0]?.id as string)).toBeNull();
  });
});

describe('unsent files per workspace', () => {
  it(`refuses an upload past ${MAX_DRAFT_FILES} unsent files; failed and sent files do not count`, async () => {
    const org = await sandboxOrg('drafts-count');
    const t = await consentedThread(org, 'whatsapp');
    const ids = await insertDrafts(
      org,
      t,
      Array.from({ length: MAX_DRAFT_FILES }, () => ({})),
    );
    const refused = await upload(org, t.conversationId);
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe('quota_exceeded');

    // A failed upload holds no file.
    await setAttachment(org, ids[0] as string, { status: 'failed' });
    expect((await upload(org, t.conversationId)).status).toBe(201);
    expect((await upload(org, t.conversationId)).status).toBe(429);

    // Nor does a sent one.
    await setAttachment(org, ids[1] as string, { messageId: await sentMessage(org, t) });
    expect((await upload(org, t.conversationId)).status).toBe(201);
  });

  it('refuses an upload that would take the unsent files past the size cap', async () => {
    const org = await sandboxOrg('drafts-bytes');
    const t = await consentedThread(org, 'whatsapp');
    const [big] = await insertDrafts(org, t, [
      {
        kind: 'document',
        mimeType: 'application/pdf',
        sizeBytes: MAX_DRAFT_BYTES - PNG.byteLength + 1,
      },
    ]);
    const refused = await upload(org, t.conversationId);
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe('quota_exceeded');

    // Exactly at the cap is allowed.
    await tenantTx(org, (tx) =>
      tx
        .update(messageAttachment)
        .set({ sizeBytes: MAX_DRAFT_BYTES - PNG.byteLength })
        .where(eq(messageAttachment.id, big as string)),
    );
    expect((await upload(org, t.conversationId)).status).toBe(201);
  });

  it('counts uploads in flight, so parallel uploads cannot pass the cap together', async () => {
    const org = await sandboxOrg('drafts-race');
    const t = await consentedThread(org, 'whatsapp');
    await insertDrafts(
      org,
      t,
      Array.from({ length: MAX_DRAFT_FILES - 2 }, () => ({})),
    );
    const results = await Promise.all(
      Array.from({ length: 6 }, () => upload(org, t.conversationId)),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(2);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
  });
});

describe('the unsent file sweep', () => {
  it('removes unsent files older than 24 hours from storage and the database, in batches', async () => {
    const org = await sandboxOrg('sweep');
    const t = await consentedThread(org, 'whatsapp');
    const old = await uploadIds(org, t, 3);
    const [fresh, sent] = await uploadIds(org, t, 2);
    // An upload that never finished and one that failed: rows with no stored file.
    const [pending, failed] = await insertDrafts(org, t, [
      { status: 'pending' },
      { status: 'failed' },
    ]);
    await setAttachment(org, sent as string, { messageId: await sentMessage(org, t) });
    await backdate(org, [...old, sent as string, pending as string, failed as string]);

    const removed = await withAppDb((db) =>
      sweepOrgDrafts(db, workerEnv, org.orgId, { batchSize: 2 }),
    );
    expect(removed).toBe(5);
    const left = (await attachmentRows(org, t)).map((row) => row.id).sort();
    expect(left).toEqual([fresh, sent].sort());
    for (const id of old) expect(await stored(org.orgId, id)).toBeNull();
    expect(await stored(org.orgId, fresh as string)).not.toBeNull();
    expect(await stored(org.orgId, sent as string)).not.toBeNull();

    // Nothing left for a second run.
    expect(await withAppDb((db) => sweepOrgDrafts(db, workerEnv, org.orgId))).toBe(0);
  });

  it("never touches another workspace's files", async () => {
    const a = await sandboxOrg('sweep-a');
    const b = await sandboxOrg('sweep-b');
    const tb = await consentedThread(b, 'whatsapp');
    const [bOld] = await uploadIds(b, tb, 1);
    await backdate(b, [bOld as string]);

    expect(await withAppDb((db) => sweepOrgDrafts(db, workerEnv, a.orgId))).toBe(0);
    expect((await attachmentRows(b, tb)).map((row) => row.id)).toEqual([bOld]);
    expect(await stored(b.orgId, bOld as string)).not.toBeNull();

    // The database function only works inside the workspace's own tenant transaction.
    await expect(
      tenantTx(a, (tx) =>
        tx.execute(sql`select * from knoqra_delete_stale_drafts(${b.orgId}, 10)`),
      ),
    ).rejects.toThrow();
    // And the app role still cannot delete an attachment by itself.
    await expect(
      tenantTx(b, (tx) =>
        tx.delete(messageAttachment).where(eq(messageAttachment.id, bOld as string)),
      ),
    ).rejects.toThrow();
    expect((await attachmentRows(b, tb)).map((row) => row.id)).toEqual([bOld]);
  });

  it('skips a draft that a send holds locked, and removes it on a later run', async () => {
    const org = await sandboxOrg('sweep-locked');
    const t = await consentedThread(org, 'whatsapp');
    const [id] = await uploadIds(org, t, 1);
    await backdate(org, [id as string]);

    // A send locks the draft row (send.ts resolveAttachment) until its transaction ends.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalLocked: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const send = tenantTx(org, async (tx) => {
      await tx
        .select({ id: messageAttachment.id })
        .from(messageAttachment)
        .where(eq(messageAttachment.id, id as string))
        .for('update');
      signalLocked();
      await held;
    });
    await locked;
    try {
      expect(await withAppDb((db) => sweepOrgDrafts(db, workerEnv, org.orgId))).toBe(0);
    } finally {
      release();
    }
    await send;
    expect((await attachmentRows(org, t)).map((row) => row.id)).toEqual([id]);
    expect(await stored(org.orgId, id as string)).not.toBeNull();

    expect(await withAppDb((db) => sweepOrgDrafts(db, workerEnv, org.orgId))).toBe(1);
    expect(await attachmentRows(org, t)).toEqual([]);
  });

  it('cannot be pointed at a temporary table the app role made', async () => {
    const org = await sandboxOrg('sweep-temp-table');
    const t = await consentedThread(org, 'whatsapp');
    const [real] = await insertDrafts(org, t, [{}]);
    await backdate(org, [real as string]);
    // A temporary table named like the real one: the function must still delete from the real one.
    const removed = await tenantTx(org, async (tx) => {
      await tx.execute(sql`
        create temporary table message_attachment (
          id text, organization_id text, direction text, message_id text, created_at timestamptz
        ) on commit drop`);
      await tx.execute(sql`
        insert into pg_temp.message_attachment
        values ('ma_decoy', ${org.orgId}, 'outbound', null, now() - interval '2 days')`);
      const result = await tx.execute<{ attachment_id: string }>(
        sql`select attachment_id from public.knoqra_delete_stale_drafts(${org.orgId}, 10)`,
      );
      return result.rows.map((row) => row.attachment_id);
    });
    expect(removed).toEqual([real]);
    expect(await attachmentRows(org, t)).toEqual([]);
  });

  it('keeps every row when the server has no file storage', async () => {
    const org = await sandboxOrg('sweep-no-bucket');
    const t = await consentedThread(org, 'whatsapp');
    const ids = await insertDrafts(org, t, [{}]);
    await backdate(org, ids);
    const noBucket = { ...workerEnv, MEDIA: undefined } as Env;
    expect(await withAppDb((db) => sweepOrgDrafts(db, noBucket, org.orgId))).toBe(0);
    expect((await attachmentRows(org, t)).map((row) => row.id)).toEqual(ids);
  });

  it('runs for every workspace from the cron job', async () => {
    const org = await sandboxOrg('sweep-cron');
    const t = await consentedThread(org, 'whatsapp');
    const [id] = await uploadIds(org, t, 1);
    await backdate(org, [id as string]);
    await runDraftSweep(workerEnv);
    expect(await attachmentRows(org, t)).toEqual([]);
    expect(await stored(org.orgId, id as string)).toBeNull();
  });
});

describe('a contact merge that folds two WhatsApp threads', () => {
  async function attachmentById(org: MessagingOrg, id: string) {
    const [row] = await tenantTx(org, (tx) =>
      tx
        .select({
          conversationId: messageAttachment.conversationId,
          messageId: messageAttachment.messageId,
        })
        .from(messageAttachment)
        .where(eq(messageAttachment.id, id)),
    );
    return row;
  }

  it("moves the source thread's files into the kept thread, so drafts still count and get swept", async () => {
    const org = await sandboxOrg('merge-files');
    const source = await consentedThread(org, 'whatsapp');
    const target = await consentedThread(org, 'whatsapp');
    const [draft, sentFile] = await uploadIds(org, source, 2);
    const sentId = await sentMessage(org, source);
    await setAttachment(org, sentFile as string, { messageId: sentId });

    const merged = await post(`/api/v1/contacts/${target.contactId}/merge`, org.cookie, {
      sourceId: source.contactId,
    });
    expect(merged.status).toBe(200);

    // Both files now belong to the kept thread; the sent one still points at its message.
    expect(await attachmentById(org, draft as string)).toEqual({
      conversationId: target.conversationId,
      messageId: null,
    });
    expect(await attachmentById(org, sentFile as string)).toEqual({
      conversationId: target.conversationId,
      messageId: sentId,
    });
    expect(await stored(org.orgId, draft as string)).not.toBeNull();
    expect(await stored(org.orgId, sentFile as string)).not.toBeNull();

    // The moved draft still counts toward the workspace's unsent files.
    await insertDrafts(
      org,
      target,
      Array.from({ length: MAX_DRAFT_FILES - 1 }, () => ({})),
    );
    const refused = await upload(org, target.conversationId);
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe('quota_exceeded');

    // And the sweep still finds it once it is old; the sent file stays.
    await backdate(org, [draft as string, sentFile as string]);
    expect(await withAppDb((db) => sweepOrgDrafts(db, workerEnv, org.orgId))).toBe(1);
    expect(await attachmentById(org, draft as string)).toBeUndefined();
    expect(await stored(org.orgId, draft as string)).toBeNull();
    expect(await attachmentById(org, sentFile as string)).toEqual({
      conversationId: target.conversationId,
      messageId: sentId,
    });
    expect(await stored(org.orgId, sentFile as string)).not.toBeNull();
  });
});
