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
import {
  buildTemplate,
  checkDraft,
  draftOf,
  metaNameOf,
  type TemplateDraft,
} from '../src/messaging/template-builder';
import { mixedBodySlots, renderMixedBody, templateBlanks } from '../src/messaging/template-fields';
import { syncWhatsAppTemplates } from '../src/messaging/whatsapp-templates';
import { tenant } from '../src/middleware/tenant';
import { messageTemplates } from '../src/routes/message-templates';
import {
  api,
  get,
  saveTelnyxCredential,
  seedSyncedNumber,
  signUp,
  signUpTeammate,
  uniqueEmail,
  withAppDb,
} from './helpers';

/*
 * The WhatsApp template builder: a template written in KNOQRA is checked against Meta's rules,
 * submitted through Telnyx to the workspace's own WhatsApp account, changed and deleted there. The
 * Telnyx stand-in below answers like the live API (checked 2026-11-30); nothing reaches Telnyx.
 */

const liveEnv = { ...env, PROVIDER: 'telnyx' } as unknown as Env;
const WABA = '895224350283834';
const NUMBER = '+12025550191';

const draft = (over: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: 'Follow up',
  category: 'utility',
  language: 'en',
  header: null,
  body: 'Hi {{first_name}}, thanks for talking with Acme on {{1}}. The details we promised are behind the button below.',
  examples: { '1': 'Monday' },
  footer: null,
  buttons: [],
  ...over,
});

describe('checkDraft', () => {
  const problemsOf = (over: Partial<TemplateDraft>) =>
    checkDraft(draft(over)).problems.map((p) => p.message);

  it('passes a template that follows the rules', () => {
    expect(checkDraft(draft()).problems).toEqual([]);
  });

  it('refuses the body shapes Meta rejects, each with a plain reason', () => {
    expect(problemsOf({ body: '' })).toEqual(['Write the message.']);
    expect(problemsOf({ body: '{{first_name}}, your order is ready for pickup today.' })).toContain(
      "The message can't start with a blank. Put a word before it, like Hi.",
    );
    expect(problemsOf({ body: 'Your order is ready for pickup today at {{1}}' })).toContain(
      "The message can't end with a blank. Put a word or a full stop after it.",
    );
    expect(
      problemsOf({ body: 'Hi {{first_name}} {{1}}, your order is ready for pickup today.' }),
    ).toContain('{{first_name}} and {{1}} are side by side. Put some words between them.');
    expect(problemsOf({ body: 'Hi {{first_name}}, see {{1}} and {{2}}.' })).toContain(
      'This message has too many blanks for its length, which Meta refuses. Add more words or use fewer blanks.',
    );
    expect(problemsOf({ body: 'Hi {{date}}, your order is ready for pickup.' })[0]).toMatch(
      /isn't a blank KNOQRA knows/,
    );
    expect(problemsOf({ body: 'Hi {{1}}, and again {{1}}, your order is ready.' })[0]).toMatch(
      /twice/,
    );
    expect(
      problemsOf({ body: 'Read more at https://example.com about your order today.' }),
    ).toContain(
      'Put links in a link button, not in the message. WhatsApp refuses templates with links in the text.',
    );
    expect(problemsOf({ body: 'Hello there.\n\n\n\nYour order is ready.' })).toContain(
      'Leave at most one empty line between paragraphs.',
    );
    expect(problemsOf({ examples: {} })).toContain(
      'Give an example for {{1}}, so Meta can see how it reads.',
    );
  });

  it('checks the header, footer and buttons', () => {
    expect(problemsOf({ header: { text: 'Order *ready*' } })).toContain(
      "The header can't have emoji or formatting (*, _, ~ or `).",
    );
    expect(problemsOf({ header: { text: 'Hi {{first_name}} there' } })[0]).toMatch(/one blank/);
    expect(problemsOf({ header: { text: 'Order {{1}} ready', example: null } })).toContain(
      'Give an example for the header blank, so Meta can see how it reads.',
    );
    expect(problemsOf({ footer: 'Reply {{1}} to stop' })).toContain(
      "The footer can't have blanks.",
    );
    const reply = (text: string) => ({ type: 'quick_reply' as const, text });
    const link = {
      type: 'url' as const,
      text: 'Open',
      url: 'https://acme.example/orders/{{1}}',
      example: 'A-100',
    };
    expect(problemsOf({ buttons: [reply('Yes'), link, reply('No')] })).toContain(
      'Keep the reply buttons next to each other.',
    );
    expect(problemsOf({ buttons: [reply('a'), reply('b'), reply('c'), reply('d')] })).toContain(
      'A template can have at most 3 buttons.',
    );
    expect(
      problemsOf({ buttons: [{ type: 'url', text: 'Go', url: 'https://bit.ly/x' }] })[0],
    ).toMatch(/link shorteners/);
    expect(
      problemsOf({ buttons: [{ type: 'url', text: 'Go', url: 'https://acme.example/{{1}}/x' }] }),
    ).toContain('A link can have one blank, {{1}}, and only at its very end.');
    expect(problemsOf({ buttons: [{ ...link, example: '../../elsewhere' }] })).toContain(
      "The link's example must stay on the same website, with no spaces.",
    );
    expect(
      problemsOf({ buttons: [{ type: 'phone', text: 'Call us', phone: '2025550100' }] }),
    ).toContain('Write the phone number with its country code, like +12025550100.');
    expect(problemsOf({ buttons: [reply('Yes'), reply('yes')] })).toContain(
      'Two buttons have the same label.',
    );
  });

  it('warns about marketing to US numbers and reviewed words in the name', () => {
    const { problems, warnings } = checkDraft(draft({ name: 'Demo offer', category: 'marketing' }));
    expect(problems).toEqual([]);
    expect(warnings.map((w) => w.message)).toEqual([
      'Names with "demo" in them get a closer look from Meta, which can slow the review.',
      "WhatsApp doesn't deliver marketing templates to US phone numbers.",
    ]);
  });
});

describe('buildTemplate and draftOf', () => {
  it('numbers the blanks in order for Meta and keeps the contact fields by name', () => {
    const built = buildTemplate(
      draft({
        header: { text: 'Your visit on {{1}} today', example: 'Monday' },
        body: 'Hi {{first_name}}, on {{7}} you asked about {{company}}. We will be in touch soon.',
        examples: { '7': 'Monday' },
        footer: 'Acme Dental',
        buttons: [
          {
            type: 'url',
            text: 'See details',
            url: 'https://acme.example/visits/{{1}}',
            example: 'v-42',
          },
          { type: 'phone', text: 'Call us', phone: '+12025550100' },
        ],
      }),
    );
    expect(built.metaName).toBe('follow_up');
    expect(built.storedBody).toBe(
      'Hi {{first_name}}, on {{2}} you asked about {{company}}. We will be in touch soon.',
    );
    expect(built.components).toEqual([
      {
        type: 'HEADER',
        format: 'TEXT',
        text: 'Your visit on {{1}} today',
        example: { header_text: ['Monday'] },
      },
      {
        type: 'BODY',
        text: 'Hi {{1}}, on {{2}} you asked about {{3}}. We will be in touch soon.',
        example: { body_text: [['Sam', 'Monday', 'Acme']] },
      },
      { type: 'FOOTER', text: 'Acme Dental' },
      {
        type: 'BUTTONS',
        buttons: [
          {
            type: 'URL',
            text: 'See details',
            url: 'https://acme.example/visits/{{1}}',
            example: ['https://acme.example/visits/v-42'],
          },
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+12025550100' },
        ],
      },
    ]);
    // The send path reads the stored body back the same way.
    expect(mixedBodySlots(built.storedBody)).toEqual(
      new Map([
        ['2', 2],
        ['first_name', 1],
        ['company', 3],
      ]),
    );
    expect(templateBlanks(built.storedBody, built.components)).toMatchObject({
      supported: true,
      fields: [
        { key: 'body.2', example: 'Monday' },
        { key: 'header.1', example: 'Monday' },
        { key: 'button.0', example: 'v-42', linkPrefix: 'https://acme.example/visits/' },
      ],
    });
    // And the builder opens it again as it was written.
    const again = draftOf({
      name: 'Follow up',
      body: built.storedBody,
      whatsappCategory: 'utility',
      whatsappLanguage: 'en',
      whatsappComponents: built.components,
    });
    expect(again).toMatchObject({
      body: built.storedBody,
      examples: { first_name: 'Sam', '2': 'Monday', company: 'Acme' },
      header: { text: 'Your visit on {{1}} today', example: 'Monday' },
      footer: 'Acme Dental',
    });
    expect(again && buildTemplate(again).components).toEqual(built.components);
  });

  it("doesn't open a template with parts the builder doesn't make", () => {
    expect(
      draftOf({
        name: 'x',
        body: 'Hi {{1}}.',
        whatsappCategory: 'utility',
        whatsappLanguage: 'en',
        whatsappComponents: [
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'Hi {{1}}.' },
        ],
      }),
    ).toBeNull();
  });

  it('makes Meta names from any name', () => {
    expect(metaNameOf('  Café — Rendez-vous #2 ')).toBe('cafe_rendez_vous_2');
    expect(metaNameOf('!!!')).toBe('');
  });

  it('fills a mixed body in one pass, so no value is read as a field', () => {
    const rendered = renderMixedBody(
      'Hi {{first_name}}, see you on {{2}} at the clinic.',
      new Map([[2, '{{first_name}}']]),
      { first_name: '{{2}}', name: '', company: '' },
    );
    expect(rendered).toEqual({
      ok: true,
      body: 'Hi {{2}}, see you on {{first_name}} at the clinic.',
      parameters: ['{{2}}', '{{first_name}}'],
    });
    expect(
      renderMixedBody('Hi {{first_name}}, on {{2}} we met.', new Map([[2, 'Monday']]), {
        first_name: '',
        name: '',
        company: '',
      }),
    ).toEqual({ ok: false, missing: ['first_name'] });
    // A body Meta could not have approved stays unsendable.
    expect(templateBlanks('Hi {{first_name}}, on {{5}} we met.', null).supported).toBe(false);
  });
});

/** A Telnyx stand-in for the template writes and the list. */
function telnyx() {
  const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  const templates = new Map<string, Record<string, unknown>>();
  let seq = 0;
  const state = {
    refuse: null as null | { status: number; body: unknown },
    /** A write that never gets an answer: the request never left, or timed out, or came back unreadable. */
    fail: null as null | 'network_error' | 'timeout' | 'unreadable',
  };
  const reply = (status: number, body: unknown) =>
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, path: url.pathname, body });
    if (state.fail === 'network_error' && method !== 'GET') throw new TypeError('fetch failed');
    if (state.fail === 'timeout' && method !== 'GET') {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }
    if (state.fail === 'unreadable' && method !== 'GET') return reply(201, { data: 'junk' });
    if (state.refuse && method !== 'GET') return reply(state.refuse.status, state.refuse.body);
    if (url.pathname === '/v2/whatsapp/message_templates' && method === 'POST') {
      seq += 1;
      const id = `01a22b0a-0000-7000-8000-${String(seq).padStart(12, '0')}`;
      const row = {
        id,
        record_type: 'whatsapp_message_template',
        template_id: String(9_000 + seq),
        name: body?.name,
        category: body?.category,
        language: body?.language,
        status: 'PENDING',
        rejection_reason: 'NONE',
        components: body?.components,
        whatsapp_business_account: { id: body?.waba_id },
      };
      templates.set(id, row);
      return reply(201, { data: row });
    }
    if (url.pathname === '/v2/whatsapp/message_templates' && method === 'GET') {
      return reply(200, { data: [...templates.values()], meta: { total_pages: 1 } });
    }
    const id = url.pathname.split('/').pop() ?? '';
    const row = templates.get(id);
    if (method === 'PATCH') {
      if (!row) return reply(404, { errors: [{ code: '10005' }] });
      Object.assign(row, { components: body?.components, status: 'PENDING' });
      return reply(200, { data: row });
    }
    if (method === 'DELETE') {
      if (!row) return reply(404, { errors: [{ code: '10005' }] });
      templates.delete(id);
      return reply(204, null);
    }
    throw new Error(`unexpected network call: ${method} ${url.pathname}`);
  }) as typeof fetch;
  return { impl, calls, templates, state };
}

async function orgOf(cookie: string): Promise<string> {
  const body = (await (await get('/api/v1/me', cookie)).json()) as {
    data: { organization: { id: string } };
  };
  return body.data.organization.id;
}

async function liveWorkspace() {
  const cookie = await signUp(uniqueEmail('wa-build'), 'Owner Builder');
  const orgId = await orgOf(cookie);
  await saveTelnyxCredential(orgId, null);
  await seedSyncedNumber(orgId, NUMBER, { whatsappWabaId: WABA });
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

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };
type TemplateJson = {
  id: string;
  name: string;
  body: string;
  approvalStatus: string;
  whatsappStatus: string | null;
  whatsappTemplateName: string | null;
  canEdit: boolean;
  onWhatsApp: boolean;
  draft: TemplateDraft | null;
  parts: unknown;
  archivedAt: string | null;
};

describe('template builder routes under a live WhatsApp sender', () => {
  let stub: ReturnType<typeof telnyx>;
  beforeEach(() => {
    stub = telnyx();
    vi.stubGlobal('fetch', stub.impl);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function request(cookie: string, path: string, method: string, body?: unknown) {
    const app = new OpenAPIHono<AppEnv>();
    app.use('/api/v1/*', requestDb, requestAuth, tenant());
    app.route('/', messageTemplates);
    const ctx = createExecutionContext();
    const response = await app.request(
      path,
      {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      liveEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
  }
  const submit = (cookie: string, body: unknown) =>
    request(cookie, '/api/v1/messaging/templates/whatsapp', 'POST', body);

  it("submits to the workspace's own account, pending, and the sync reads Meta's verdict", async () => {
    const { cookie, orgId } = await liveWorkspace();
    const response = await submit(cookie, draft());
    expect(response.status).toBe(201);
    const created = ((await response.json()) as Envelope<TemplateJson>).data;
    expect(created).toMatchObject({
      name: 'Follow up',
      approvalStatus: 'pending',
      whatsappStatus: 'PENDING',
      whatsappTemplateName: 'follow_up',
      onWhatsApp: true,
      canEdit: false,
    });
    const post = stub.calls.find((c) => c.method === 'POST');
    expect(post?.body).toMatchObject({
      waba_id: WABA,
      name: 'follow_up',
      category: 'UTILITY',
      language: 'en',
    });
    // Meta approves it; the next sync makes it sendable without importing it a second time.
    for (const row of stub.templates.values()) row.status = 'APPROVED';
    await withAppDb((db) => syncWhatsAppTemplates(db, liveEnv, orgId, { fetch: stub.impl }));
    const rows = await withAppDb((db) =>
      withTenant(db, orgId, (tx) => tx.select().from(messageTemplate)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      approvalStatus: 'approved',
      body: 'Hi {{first_name}}, thanks for talking with Acme on {{2}}. The details we promised are behind the button below.',
    });
    const [audit] = await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx
          .select()
          .from(auditEvent)
          .where(and(eq(auditEvent.action, 'template.submit'), eq(auditEvent.outcome, 'allowed'))),
      ),
    );
    expect(audit?.metadata).toEqual({ category: 'utility', language: 'en', sandbox: false });
  });

  it('refuses a broken draft before calling WhatsApp, and a name WhatsApp already has', async () => {
    const { cookie } = await liveWorkspace();
    const broken = await submit(cookie, draft({ body: '{{1}} hello' }));
    expect(broken.status).toBe(400);
    expect(stub.calls).toEqual([]);
    expect((await submit(cookie, draft())).status).toBe(201);
    const again = await submit(cookie, draft({ name: 'Follow-up' }));
    expect(again.status).toBe(409);
    expect(((await again.json()) as Envelope<null>).error?.message).toMatch(
      /WhatsApp already has a template called follow_up/,
    );
  });

  it("shows WhatsApp's reason when it refuses the template", async () => {
    const { cookie } = await liveWorkspace();
    stub.state.refuse = {
      status: 400,
      body: { errors: [{ code: '10015', detail: 'Body text contains an invalid parameter.' }] },
    };
    const response = await submit(cookie, draft());
    expect(response.status).toBe(422);
    expect(((await response.json()) as Envelope<null>).error?.message).toBe(
      'WhatsApp refused this template: Body text contains an invalid parameter.',
    );
  });

  it('checks a draft with the names it would clash with, and the preview', async () => {
    const { cookie } = await liveWorkspace();
    const response = await request(cookie, '/api/v1/messaging/templates/whatsapp/check', 'POST', {
      draft: draft({
        buttons: [
          {
            type: 'url',
            text: 'See details',
            url: 'https://acme.example/visits/{{1}}',
            example: 'v-42',
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const check = ((await response.json()) as Envelope<Record<string, unknown>>).data;
    expect(check).toMatchObject({
      problems: [],
      metaName: 'follow_up',
      body: 'Hi Sam, thanks for talking with Acme on Monday. The details we promised are behind the button below.',
      parts: {
        buttons: [{ type: 'url', text: 'See details', url: 'https://acme.example/visits/v-42' }],
      },
      editsLeft: null,
      writesLeft: 20,
    });
  });

  it('warns as the WhatsApp account nears its 250 templates', async () => {
    const { cookie, orgId } = await liveWorkspace();
    const check = async () =>
      (
        (await (
          await request(cookie, '/api/v1/messaging/templates/whatsapp/check', 'POST', {
            draft: draft(),
          })
        ).json()) as Envelope<{ warnings: { message: string }[] }>
      ).data?.warnings.map((w) => w.message);
    expect(await check()).toEqual([]);
    await withAppDb((db) =>
      withTenant(db, orgId, (tx) =>
        tx.insert(messageTemplate).values(
          Array.from({ length: 240 }, (_, i) => ({
            organizationId: orgId,
            name: `Imported ${i}`,
            channel: 'whatsapp' as const,
            body: 'Hello there, thanks for your visit.',
            approvalStatus: 'approved' as const,
            providerTemplateId: `provider-${i}`,
            whatsappTemplateName: `imported_${i}`,
            whatsappLanguage: 'en',
            whatsappWabaId: WABA,
          })),
        ),
      ),
    );
    expect(await check()).toEqual([
      'You have 240 templates on your WhatsApp account. WhatsApp allows 250 until your business is verified.',
    ]);
  }, 60_000);

  it('changes an approved template once a day, and Meta reviews it again', async () => {
    const { cookie, orgId } = await liveWorkspace();
    const created = ((await (await submit(cookie, draft())).json()) as Envelope<TemplateJson>).data;
    if (!created) throw new Error('no template');
    const path = `/api/v1/messaging/templates/${created.id}/whatsapp`;
    // In review: no change yet.
    expect((await request(cookie, path, 'PUT', draft())).status).toBe(409);
    for (const row of stub.templates.values()) row.status = 'APPROVED';
    await withAppDb((db) => syncWhatsAppTemplates(db, liveEnv, orgId, { fetch: stub.impl }));
    const listed = (await (
      await get('/api/v1/messaging/templates?channel=whatsapp', cookie)
    ).json()) as Envelope<{
      items: TemplateJson[];
    }>;
    expect(listed.data?.items[0]?.canEdit).toBe(true);

    const changed = draft({ body: draft().body.replace('promised', 'talked about') });
    const response = await request(cookie, path, 'PUT', changed);
    expect(response.status).toBe(200);
    expect(((await response.json()) as Envelope<TemplateJson>).data).toMatchObject({
      approvalStatus: 'pending',
      whatsappStatus: 'PENDING',
    });
    expect(stub.calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      components: buildTemplate(changed).components,
    });
    // The category stays; a second change the same day waits.
    expect((await request(cookie, path, 'PUT', draft({ category: 'marketing' }))).status).toBe(409);
    for (const row of stub.templates.values()) row.status = 'APPROVED';
    await withAppDb((db) =>
      syncWhatsAppTemplates(db, liveEnv, orgId, {
        fetch: stub.impl,
        now: new Date(Date.now() + 60_000),
      }),
    );
    const second = await request(cookie, path, 'PUT', draft());
    expect(second.status).toBe(429);
    expect(((await second.json()) as Envelope<null>).error?.message).toBe(
      'Meta allows one change a day to an approved template. Try again tomorrow.',
    );
  });

  it('counts writes that arrive together one after another, so the cap holds', async () => {
    const { cookie } = await liveWorkspace();
    const named = (i: number) => draft({ name: `Offer number ${i}`, examples: { '1': 'Monday' } });
    const answers = await Promise.all(
      Array.from({ length: 24 }, (_, i) => submit(cookie, named(i))),
    );
    const statuses = answers.map((r) => r.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(20);
    expect(statuses.filter((status) => status === 429)).toHaveLength(4);
    // Only the 20 that fit reached WhatsApp.
    expect(stub.calls.filter((c) => c.method === 'POST')).toHaveLength(20);
  }, 120_000);

  it('gives a write back when WhatsApp refuses it', async () => {
    const { cookie } = await liveWorkspace();
    const left = async () =>
      (
        (await (
          await request(cookie, '/api/v1/messaging/templates/whatsapp/check', 'POST', {
            draft: draft(),
          })
        ).json()) as Envelope<{ writesLeft: number }>
      ).data?.writesLeft;
    expect(await left()).toBe(20);
    stub.state.refuse = { status: 400, body: { errors: [{ code: '10015', detail: 'No.' }] } };
    expect((await submit(cookie, draft())).status).toBe(422);
    expect(await left()).toBe(20);
    stub.state.refuse = null;
    expect((await submit(cookie, draft())).status).toBe(201);
    expect(await left()).toBe(19);
  });

  it("keeps a write's place only when it may have reached WhatsApp", async () => {
    const { cookie } = await liveWorkspace();
    const left = async () =>
      (
        (await (
          await request(cookie, '/api/v1/messaging/templates/whatsapp/check', 'POST', {
            draft: draft(),
          })
        ).json()) as Envelope<{ writesLeft: number }>
      ).data?.writesLeft;
    // The request never left: the place comes back.
    stub.state.fail = 'network_error';
    expect((await submit(cookie, draft())).status).toBe(502);
    expect(await left()).toBe(20);
    // No answer in time: the template may exist, so the place stays.
    stub.state.fail = 'timeout';
    expect((await submit(cookie, draft())).status).toBe(502);
    expect(await left()).toBe(19);
    // An answer that can't be read: the template may exist, and the words say to check with Meta.
    stub.state.fail = 'unreadable';
    const unreadable = await submit(cookie, draft());
    expect(unreadable.status).toBe(502);
    expect(((await unreadable.json()) as Envelope<null>).error?.message).toContain(
      "couldn't read the answer",
    );
    expect(await left()).toBe(18);
  });

  it("doesn't use up an approved template's daily change when the request never left", async () => {
    const { cookie, orgId } = await liveWorkspace();
    const created = ((await (await submit(cookie, draft())).json()) as Envelope<TemplateJson>).data;
    if (!created) throw new Error('no template');
    const path = `/api/v1/messaging/templates/${created.id}/whatsapp`;
    for (const row of stub.templates.values()) row.status = 'APPROVED';
    await withAppDb((db) => syncWhatsAppTemplates(db, liveEnv, orgId, { fetch: stub.impl }));
    stub.state.fail = 'network_error';
    expect((await request(cookie, path, 'PUT', draft())).status).toBe(502);
    stub.state.fail = null;
    expect((await request(cookie, path, 'PUT', draft())).status).toBe(200);
  }, 60_000);

  it("doesn't count changes made while a template was rejected against Meta's limit", async () => {
    const { cookie, orgId } = await liveWorkspace();
    const created = ((await (await submit(cookie, draft())).json()) as Envelope<TemplateJson>).data;
    if (!created) throw new Error('no template');
    const path = `/api/v1/messaging/templates/${created.id}/whatsapp`;
    const settle = async (status: 'APPROVED' | 'REJECTED') => {
      for (const row of stub.templates.values()) row.status = status;
      await withAppDb((db) => syncWhatsAppTemplates(db, liveEnv, orgId, { fetch: stub.impl }));
    };
    // Fixed three times while Meta kept rejecting it: no limit applies.
    for (let i = 0; i < 3; i += 1) {
      await settle('REJECTED');
      const fix = draft({ body: draft().body.replace('promised', `promised${'!'.repeat(i)}`) });
      expect((await request(cookie, path, 'PUT', fix)).status).toBe(200);
    }
    // Then approved: its first change since is allowed, and the next one the same day waits.
    await settle('APPROVED');
    expect((await request(cookie, path, 'PUT', draft())).status).toBe(200);
    await settle('APPROVED');
    expect((await request(cookie, path, 'PUT', draft())).status).toBe(429);
  }, 60_000);

  it('deletes at WhatsApp and holds the name for 30 days', async () => {
    const { cookie } = await liveWorkspace();
    const created = ((await (await submit(cookie, draft())).json()) as Envelope<TemplateJson>).data;
    if (!created) throw new Error('no template');
    const response = await request(
      cookie,
      `/api/v1/messaging/templates/${created.id}/whatsapp`,
      'DELETE',
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as Envelope<TemplateJson>).data).toMatchObject({
      whatsappStatus: 'DELETED',
      onWhatsApp: false,
    });
    expect(stub.templates.size).toBe(0);
    expect((await submit(cookie, draft())).status).toBe(409);
  });

  it('lets only owners and admins write templates', async () => {
    const { orgId } = await liveWorkspace();
    const mate = await signUpTeammate(orgId);
    expect((await submit(mate.cookie, draft())).status).toBe(403);
    expect(
      (
        await request(mate.cookie, '/api/v1/messaging/templates/whatsapp/check', 'POST', {
          draft: draft(),
        })
      ).status,
    ).toBe(403);
    expect(stub.calls).toEqual([]);
  });
});

describe('template builder in the sandbox', () => {
  it('approves a sandbox template at once, without WhatsApp, and lets it change', async () => {
    const cookie = await signUp(uniqueEmail('wa-build-sb'), 'Owner Sandbox');
    const sandbox = await api('/api/v1/messaging/sandbox', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ sms: 'approved', whatsapp: 'approved' }),
    });
    expect(sandbox.status).toBe(200);
    const send = (method: string, path: string, body: unknown) =>
      api(path, {
        method,
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      });
    const response = await send('POST', '/api/v1/messaging/templates/whatsapp', draft());
    expect(response.status).toBe(201);
    const created = ((await response.json()) as Envelope<TemplateJson>).data;
    expect(created).toMatchObject({ approvalStatus: 'approved', onWhatsApp: false, canEdit: true });
    const changed = await send(
      'PUT',
      `/api/v1/messaging/templates/${created?.id}/whatsapp`,
      draft({ name: 'Follow up again' }),
    );
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as Envelope<TemplateJson>).data).toMatchObject({
      name: 'Follow up again',
      approvalStatus: 'approved',
    });
  });

  it('asks for a WhatsApp number first when there is none', async () => {
    const cookie = await signUp(uniqueEmail('wa-build-none'), 'Owner None');
    const response = await api('/api/v1/messaging/templates/whatsapp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(draft()),
    });
    expect(response.status).toBe(409);
  });
});
