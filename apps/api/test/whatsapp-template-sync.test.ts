import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { OpenAPIHono } from '@hono/zod-openapi';
import { auditEvent, channelConnection, messageTemplate, withTenant } from '@knoqra/db';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { requestAuth } from '../src/lib/auth-context';
import type { AppEnv } from '../src/lib/context';
import { requestDb } from '../src/lib/db';
import { needsSendFields } from '../src/messaging/send';
import {
  approvalOf,
  syncWhatsAppTemplates,
  TEMPLATE_FULL_SYNC_MS,
  whatsappTemplateSyncOrg,
} from '../src/messaging/whatsapp-templates';
import { tenant } from '../src/middleware/tenant';
import { messageTemplates } from '../src/routes/message-templates';
import {
  get,
  saveTelnyxCredential,
  seedSyncedNumber,
  signUp,
  signUpTeammate,
  uniqueEmail,
  withAppDb,
} from './helpers';

/*
 * The WhatsApp template sync reads Meta's verdict on each template through Telnyx. A workspace's
 * templates are its WhatsApp sender's account's templates and nothing else: on a platform key the
 * Telnyx account is shared between workspaces, so a row of another account is never stored, even
 * when Telnyx ignores the account filter.
 */

const liveEnv = { ...env, PROVIDER: 'telnyx' } as unknown as Env;
const WABA = '895224350283834';
const OTHER_WABA = '111111111111111';
const NUMBER = '+12025550190';

type Row = Record<string, unknown>;
let rowSeq = 0;
/** A template row shaped like Telnyx's live answer (2026-11-30). */
function tpl(over: Row = {}): Row {
  rowSeq += 1;
  return {
    id: `01a1eebd-0000-7000-8000-${String(rowSeq).padStart(12, '0')}`,
    record_type: 'whatsapp_message_template',
    template_id: String(1_000_000 + rowSeq),
    name: `tpl_${rowSeq}`,
    category: 'UTILITY',
    language: 'en_US',
    status: 'APPROVED',
    rejection_reason: 'NONE',
    quality_rating: 'UNKNOWN',
    parameter_format: 'POSITIONAL',
    components: [{ type: 'BODY', text: 'Your table is ready.' }],
    whatsapp_business_account: { id: WABA },
    ...over,
  };
}

/** A Telnyx stand-in that answers the template list with `rows` (ignoring the filter, like a bad day). */
function templatesFetch(state: { rows: Row[]; status?: number }) {
  const calls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(`${url.pathname}?${url.searchParams}`);
    if (url.pathname === '/v2/whatsapp/message_templates') {
      if (state.status && state.status !== 200) {
        return new Response(JSON.stringify({ errors: [{ code: '10011' }] }), {
          status: state.status,
        });
      }
      return new Response(
        JSON.stringify({ data: state.rows, meta: { page_number: 1, total_pages: 1 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected network call: ${url.pathname}`);
  }) as typeof fetch;
  return { impl, calls };
}

async function orgOf(cookie: string): Promise<string> {
  const body = (await (await get('/api/v1/me', cookie)).json()) as {
    data: { organization: { id: string } };
  };
  return body.data.organization.id;
}

/** A workspace whose live Telnyx WhatsApp sender's number belongs to `waba`. */
async function liveWorkspace(waba: string | null = WABA) {
  const cookie = await signUp(uniqueEmail('wa-tpl'), 'Owner Templates');
  const orgId = await orgOf(cookie);
  await saveTelnyxCredential(orgId, null);
  await seedSyncedNumber(orgId, NUMBER, { whatsappWabaId: waba });
  await withAppDb((db) =>
    withTenant(db, orgId, (tx) =>
      tx.insert(channelConnection).values({
        organizationId: orgId,
        channel: 'whatsapp',
        provider: 'telnyx',
        address: NUMBER,
        registrationStatus: 'approved',
      }),
    ),
  );
  return { cookie, orgId };
}

const templatesOf = (orgId: string) =>
  withAppDb((db) =>
    withTenant(db, orgId, (tx) =>
      tx.select().from(messageTemplate).where(eq(messageTemplate.channel, 'whatsapp')),
    ),
  );

const sync = (orgId: string, fetchImpl: typeof fetch, now?: Date) =>
  withAppDb((db) =>
    syncWhatsAppTemplates(db, liveEnv, orgId, { fetch: fetchImpl, ...(now ? { now } : {}) }),
  );

describe('syncWhatsAppTemplates', () => {
  it("imports the account's templates and takes Meta's status, category and reason", async () => {
    const { orgId } = await liveWorkspace();
    const approved = tpl({ name: 'table_ready' });
    const rejected = tpl({
      name: 'promo',
      category: 'MARKETING',
      status: 'REJECTED',
      rejection_reason: 'INVALID_FORMAT',
    });
    const paused = tpl({ name: 'reminder', status: 'PAUSED', quality_rating: 'RED' });
    const fake = templatesFetch({ rows: [approved, rejected, paused] });

    const result = await sync(orgId, fake.impl);

    expect(result).toEqual({ kind: 'synced', imported: 3, updated: 0, notFound: 0 });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toContain(`filter%5Bwaba_id%5D=${WABA}`);
    const rows = await templatesOf(orgId);
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.get('table_ready')).toMatchObject({
      approvalStatus: 'approved',
      whatsappStatus: 'APPROVED',
      whatsappCategory: 'utility',
      whatsappTemplateName: 'table_ready',
      whatsappLanguage: 'en_US',
      whatsappWabaId: WABA,
      providerTemplateId: approved.id,
      body: 'Your table is ready.',
      whatsappRejectionReason: null,
    });
    expect(byName.get('promo')).toMatchObject({
      approvalStatus: 'rejected',
      whatsappCategory: 'marketing',
      whatsappRejectionReason: 'INVALID_FORMAT',
    });
    expect(byName.get('reminder')).toMatchObject({
      approvalStatus: 'paused',
      whatsappQuality: 'RED',
    });
    const [sender] = await withAppDb((db) =>
      withTenant(db, orgId, (tx) => tx.select().from(channelConnection)),
    );
    expect(sender?.templatesSyncedAt).not.toBeNull();
    const audits = await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx.select().from(auditEvent).where(eq(auditEvent.action, 'template.sync')),
      ),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toMatchObject({ imported: 3, complete: true });
  });

  it("never stores another account's template, even when Telnyx ignores the filter", async () => {
    const { orgId } = await liveWorkspace();
    const mine = tpl({ name: 'mine' });
    const theirs = tpl({ name: 'theirs', whatsapp_business_account: { id: OTHER_WABA } });
    const unknown = tpl({ name: 'unknown', whatsapp_business_account: null });
    await sync(orgId, templatesFetch({ rows: [mine, theirs, unknown] }).impl);
    expect((await templatesOf(orgId)).map((r) => r.name)).toEqual(['mine']);
  });

  it('links a template entered by hand to its Meta template, and imports nothing twice', async () => {
    const { orgId } = await liveWorkspace();
    const [hand] = await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx
          .insert(messageTemplate)
          .values({
            organizationId: orgId,
            name: 'Table ready',
            channel: 'whatsapp',
            body: 'Hi {{first_name}}, your table is ready.',
            approvalStatus: 'pending',
            whatsappTemplateName: 'table_ready',
            whatsappLanguage: 'en_US',
            createdBy: 'user-hand',
          })
          .returning(),
      ),
    );
    const meta = tpl({
      name: 'table_ready',
      components: [{ type: 'BODY', text: 'Hi {{1}}, your table is ready.' }],
    });
    const fake = templatesFetch({ rows: [meta] });
    expect(await sync(orgId, fake.impl)).toEqual({
      kind: 'synced',
      imported: 0,
      updated: 1,
      notFound: 0,
    });
    expect(await sync(orgId, fake.impl)).toEqual({
      kind: 'synced',
      imported: 0,
      updated: 1,
      notFound: 0,
    });
    const rows = await templatesOf(orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: hand?.id,
      name: 'Table ready',
      body: 'Hi {{first_name}}, your table is ready.',
      approvalStatus: 'approved',
      providerTemplateId: meta.id,
    });
  });

  it("refreshes an imported template's body when Meta's changes, and keeps a hand-written one", async () => {
    const { cookie, orgId } = await liveWorkspace();
    const imported = tpl({ name: 'check_done', components: [{ type: 'BODY', text: 'Hi {{1}}' }] });
    const linked = tpl({
      name: 'table_ready',
      components: [{ type: 'BODY', text: 'Hi {{1}}, your table is ready.' }],
    });
    await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx.insert(messageTemplate).values({
          organizationId: orgId,
          name: 'Table ready',
          channel: 'whatsapp',
          body: 'Hi {{first_name}}, your table is ready.',
          approvalStatus: 'pending',
          whatsappTemplateName: 'table_ready',
          whatsappLanguage: 'en_US',
          createdBy: 'user-hand',
        }),
      ),
    );
    await sync(orgId, templatesFetch({ rows: [imported, linked] }).impl);

    // The owner edits both templates in Meta: one blank more in each.
    const edited = { ...imported, components: [{ type: 'BODY', text: 'Hi {{1}}, on {{2}}' }] };
    const editedLinked = {
      ...linked,
      components: [{ type: 'BODY', text: 'Hi {{1}}, your table for {{2}} is ready.' }],
    };
    await sync(orgId, templatesFetch({ rows: [edited, editedLinked] }).impl);

    const byName = new Map((await templatesOf(orgId)).map((r) => [r.name, r]));
    expect(byName.get('check_done')?.body).toBe('Hi {{1}}, on {{2}}');
    expect(byName.get('Table ready')?.body).toBe('Hi {{first_name}}, your table is ready.');
    const r = await get('/api/v1/messaging/templates?channel=whatsapp', cookie);
    const items = (
      (await r.json()) as {
        data: { items: Array<{ name: string; sendFields: Array<{ key: string }> }> };
      }
    ).data.items;
    expect(items.find((t) => t.name === 'check_done')?.sendFields.map((f) => f.key)).toEqual([
      'body.1',
      'body.2',
    ]);
  });

  it("brings an import that drifted before bodies were refreshed back to Meta's body", async () => {
    // Before bodies were refreshed, the sync wrote Meta's components on every read but kept the
    // body it imported: an import Meta edited since holds Meta's new text in its components and
    // the old text, here with no blanks at all, in its body.
    const { orgId } = await liveWorkspace();
    const imported = tpl({
      name: 'table_ready',
      components: [{ type: 'BODY', text: 'Your table is ready.' }],
    });
    const written = tpl({
      name: 'visit_soon',
      components: [{ type: 'BODY', text: 'See you soon.' }],
    });
    await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx.insert(messageTemplate).values({
          organizationId: orgId,
          name: 'Visit soon',
          channel: 'whatsapp',
          body: 'See you soon, {{first_name}}.',
          approvalStatus: 'pending',
          whatsappTemplateName: 'visit_soon',
          whatsappLanguage: 'en_US',
          createdBy: 'user-hand',
        }),
      ),
    );
    await sync(orgId, templatesFetch({ rows: [imported, written] }).impl);
    const editedImport = [{ type: 'BODY', text: 'Hi {{1}}, your table is ready.' }];
    const editedWritten = [{ type: 'BODY', text: 'See you on {{1}}.' }];
    await withAppDb((db) =>
      withTenant(db, orgId, async (tx) => {
        await tx
          .update(messageTemplate)
          .set({ whatsappComponents: editedImport })
          .where(eq(messageTemplate.name, 'table_ready'));
        await tx
          .update(messageTemplate)
          .set({ whatsappComponents: editedWritten })
          .where(eq(messageTemplate.name, 'Visit soon'));
      }),
    );

    await sync(
      orgId,
      templatesFetch({
        rows: [
          { ...imported, components: editedImport },
          { ...written, components: editedWritten },
        ],
      }).impl,
    );

    const byName = new Map((await templatesOf(orgId)).map((r) => [r.name, r]));
    expect(byName.get('table_ready')?.body).toBe('Hi {{1}}, your table is ready.');
    expect(byName.get('Visit soon')?.body).toBe('See you soon, {{first_name}}.');
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
  ])("never empties a stored body when Meta's body text is %s", async (_label, text) => {
    const { orgId } = await liveWorkspace();
    const imported = tpl({ name: 'check_done', components: [{ type: 'BODY', text: 'Hi {{1}}' }] });
    await sync(orgId, templatesFetch({ rows: [imported] }).impl);
    await sync(
      orgId,
      templatesFetch({ rows: [{ ...imported, components: [{ type: 'BODY', text }] }] }).impl,
    );
    const [row] = await templatesOf(orgId);
    expect(row?.body).toBe('Hi {{1}}');
  });

  it('names an import after its language when the name is taken', async () => {
    const { orgId } = await liveWorkspace();
    const en = tpl({ name: 'hello', language: 'en' });
    const es = tpl({ name: 'hello', language: 'es' });
    await sync(orgId, templatesFetch({ rows: [en, es] }).impl);
    expect((await templatesOf(orgId)).map((r) => r.name).sort()).toEqual(['hello', 'hello (es)']);
  });

  it('marks a template the account no longer has as not found, only after a complete read', async () => {
    const { orgId } = await liveWorkspace();
    const kept = tpl({ name: 'kept' });
    const gone = tpl({ name: 'gone' });
    await sync(orgId, templatesFetch({ rows: [kept, gone] }).impl);

    // A row Telnyx answers that can't be read makes the listing incomplete: nothing is taken as gone.
    await sync(orgId, templatesFetch({ rows: [kept, { id: 'broken' }] }).impl);
    let byName = new Map((await templatesOf(orgId)).map((r) => [r.name, r]));
    expect(byName.get('gone')?.approvalStatus).toBe('approved');

    const result = await sync(orgId, templatesFetch({ rows: [kept] }).impl);
    expect(result).toMatchObject({ kind: 'synced', notFound: 1 });
    byName = new Map((await templatesOf(orgId)).map((r) => [r.name, r]));
    expect(byName.get('gone')).toMatchObject({
      approvalStatus: 'pending',
      whatsappStatus: 'NOT_FOUND',
    });
    expect(byName.get('kept')?.approvalStatus).toBe('approved');
  });

  it('asks nothing without a live sender whose account is known', async () => {
    const unknownAccount = await liveWorkspace(null);
    const fake = templatesFetch({ rows: [tpl()] });
    expect(await sync(unknownAccount.orgId, fake.impl)).toEqual({ kind: 'no_account' });
    const fakeEnv = await withAppDb((db) =>
      syncWhatsAppTemplates(
        db,
        { ...env, PROVIDER: 'fake' } as unknown as Env,
        unknownAccount.orgId,
        {
          fetch: fake.impl,
        },
      ),
    );
    expect(fakeEnv).toEqual({ kind: 'no_account' });
    const plain = await signUp(uniqueEmail('wa-tpl-none'), 'No Sender');
    expect(await sync(await orgOf(plain), fake.impl)).toEqual({ kind: 'no_account' });
    expect(fake.calls).toEqual([]);
  });

  it('changes nothing when Telnyx refuses', async () => {
    const { orgId } = await liveWorkspace();
    const result = await sync(orgId, templatesFetch({ rows: [], status: 429 }).impl);
    expect(result).toEqual({ kind: 'provider_error', status: 429, code: '10011' });
    const [sender] = await withAppDb((db) =>
      withTenant(db, orgId, (tx) => tx.select().from(channelConnection)),
    );
    expect(sender?.templatesSyncedAt).toBeNull();
  });
});

describe('whatsappTemplateSyncOrg (the cron step)', () => {
  it('reads a new sender at once, then only while a template is in review or a day has passed', async () => {
    const { orgId } = await liveWorkspace();
    const pending = tpl({ name: 'in_review', status: 'PENDING' });
    const fake = templatesFetch({ rows: [pending] });
    const t0 = new Date();
    const run = (now: Date) =>
      withAppDb((db) => whatsappTemplateSyncOrg(db, liveEnv, orgId, { fetch: fake.impl, now }));

    expect(await run(t0)).toMatchObject({ kind: 'synced', imported: 1 });
    // Still in review: read again on the next run.
    expect(await run(new Date(t0.getTime() + 5 * 60_000))).toMatchObject({ kind: 'synced' });
    // Approved: nothing is due until a day has passed.
    pending.status = 'APPROVED';
    await run(new Date(t0.getTime() + 10 * 60_000));
    expect(await run(new Date(t0.getTime() + 15 * 60_000))).toBeNull();
    expect(fake.calls).toHaveLength(3);
    expect(await run(new Date(t0.getTime() + 10 * 60_000 + TEMPLATE_FULL_SYNC_MS))).toMatchObject({
      kind: 'synced',
    });
  });

  it('is not kept due by a template Meta has no name for', async () => {
    const { orgId } = await liveWorkspace();
    await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx.insert(messageTemplate).values({
          organizationId: orgId,
          name: 'No Meta name',
          channel: 'whatsapp',
          body: 'Hi {{first_name}}',
          approvalStatus: 'pending',
        }),
      ),
    );
    const fake = templatesFetch({ rows: [] });
    const t0 = new Date();
    const run = (now: Date) =>
      withAppDb((db) => whatsappTemplateSyncOrg(db, liveEnv, orgId, { fetch: fake.impl, now }));
    expect(await run(t0)).toMatchObject({ kind: 'synced' });
    expect(await run(new Date(t0.getTime() + 5 * 60_000))).toBeNull();
    expect(fake.calls).toHaveLength(1);
  });

  it('does nothing on a deployment that is not live on Telnyx', async () => {
    const { orgId } = await liveWorkspace();
    const fake = templatesFetch({ rows: [tpl()] });
    const result = await withAppDb((db) =>
      whatsappTemplateSyncOrg(db, { ...env, PROVIDER: 'fake' } as unknown as Env, orgId, {
        fetch: fake.impl,
      }),
    );
    expect(result).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});

describe('template routes under a live WhatsApp sender', () => {
  let stub: ReturnType<typeof templatesFetch>;
  beforeEach(() => {
    stub = templatesFetch({ rows: [tpl({ name: 'from_meta' })] });
    vi.stubGlobal('fetch', stub.impl);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function request(cookie: string, path: string, method = 'POST') {
    const app = new OpenAPIHono<AppEnv>();
    app.use('/api/v1/*', requestDb, requestAuth, tenant());
    app.route('/', messageTemplates);
    const ctx = createExecutionContext();
    const response = await app.request(
      path,
      {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      },
      liveEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  }

  it("reads Meta's statuses on request, once per 30 seconds, for owners and admins only", async () => {
    const { cookie, orgId } = await liveWorkspace();
    const first = await request(cookie, '/api/v1/messaging/templates/sync');
    expect(first.status).toBe(200);
    const body = (await first.json()) as {
      data: {
        result: string;
        items: {
          name: string;
          approvalStatus: string;
          whatsappStatus: string;
          needsFields: boolean;
        }[];
      };
    };
    expect(body.data.result).toBe('synced');
    expect(body.data.items).toMatchObject([
      {
        name: 'from_meta',
        approvalStatus: 'approved',
        whatsappStatus: 'APPROVED',
        needsFields: false,
      },
    ]);
    const again = (await (await request(cookie, '/api/v1/messaging/templates/sync')).json()) as {
      data: { result: string };
    };
    expect(again.data.result).toBe('recent');
    expect(stub.calls).toHaveLength(1);

    const mate = await signUpTeammate(orgId);
    expect((await request(mate.cookie, '/api/v1/messaging/templates/sync')).status).toBe(403);
  });

  it('no longer lets an owner mark a template approved by hand', async () => {
    const { cookie, orgId } = await liveWorkspace();
    const [row] = await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx
          .insert(messageTemplate)
          .values({
            organizationId: orgId,
            name: 'Hand',
            channel: 'whatsapp',
            body: 'Hi {{first_name}}',
            approvalStatus: 'pending',
            whatsappTemplateName: 'hand',
            whatsappLanguage: 'en_US',
          })
          .returning(),
      ),
    );
    const r = await request(cookie, `/api/v1/messaging/templates/${row?.id}/approve`);
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain(
      'read from your WhatsApp account automatically',
    );
    const [after] = await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx
          .select()
          .from(messageTemplate)
          .where(and(eq(messageTemplate.id, row?.id ?? ''))),
      ),
    );
    expect(after?.approvalStatus).toBe('pending');
  });
});

describe('approvalOf and needsSendFields', () => {
  it("maps Meta's statuses onto what KNOQRA acts on", () => {
    expect(approvalOf('APPROVED')).toBe('approved');
    expect(approvalOf('REJECTED')).toBe('rejected');
    expect(approvalOf('LIMIT_EXCEEDED')).toBe('rejected');
    expect(approvalOf('PAUSED')).toBe('paused');
    expect(approvalOf('DISABLED')).toBe('disabled');
    expect(approvalOf('DELETED')).toBe('disabled');
    expect(approvalOf('PENDING')).toBe('pending');
    expect(approvalOf('IN_APPEAL')).toBe('pending');
    expect(approvalOf('SOMETHING_NEW')).toBe('pending');
  });

  it("flags numbered blanks and a header or button blank, not KNOQRA's contact fields", () => {
    expect(needsSendFields('Hi {{first_name}}', null)).toBe(false);
    expect(needsSendFields('Order {{1}} is ready', null)).toBe(true);
    expect(
      needsSendFields('Hi {{first_name}}', [
        { type: 'BODY', text: 'Hi {{1}}' },
        { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://example.com/{{1}}' }] },
      ]),
    ).toBe(true);
    expect(
      needsSendFields('Hi {{first_name}}', [
        { type: 'BODY', text: 'Hi {{1}}' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }] },
      ]),
    ).toBe(false);
  });
});
