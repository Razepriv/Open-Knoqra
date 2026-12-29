import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { OpenAPIHono } from '@hono/zod-openapi';
import { STARTER_KEYS } from '@knoqra/core';
import { channelConnection, messageTemplate, withTenant } from '@knoqra/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { requestAuth } from '../src/lib/auth-context';
import type { AppEnv } from '../src/lib/context';
import { requestDb } from '../src/lib/db';
import { buildTemplate, checkDraft } from '../src/messaging/template-builder';
import { starterDraft } from '../src/messaging/template-starters';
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
 * The starter templates offered when WhatsApp connects: an owner or admin picks them, the
 * account's existing templates are read first, a name it already has is skipped, and the rest go
 * to Meta through the builder's own submission. The Telnyx stand-in answers like the live API.
 */

const liveEnv = { ...env, PROVIDER: 'telnyx' } as unknown as Env;
const WABA = '895224350283835';
const NUMBER = '+12025550192';

describe('starter drafts', () => {
  it("follow Meta's rules and number their blanks in order", () => {
    const links = { website: 'https://acme.example', phone: NUMBER };
    const metaBodies = STARTER_KEYS.map((key) => {
      const draft = starterDraft(key, 'Acme Dental', links);
      if (typeof draft === 'string') throw new Error(draft);
      expect(checkDraft(draft).problems).toEqual([]);
      const body = buildTemplate(draft).components.find((c) => c.type === 'BODY') as {
        text: string;
      };
      return body.text;
    });
    expect(metaBodies).toEqual([
      'Hi, this is Acme Dental. We saw a missed call from you on {{1}}. Tell us here what you need, or use the call button to try us again.',
      'Hi {{1}}, thanks for talking with Acme Dental on {{2}}. The details we promised are behind the button below. Any questions, just reply to this message.',
      "Hi {{1}}, it's Acme Dental. Save this number: if you ever need us, send a message here and we'll get back to you.",
      "Hi {{1}}, it's Acme Dental. On {{2}} you asked to carry on our chat over WhatsApp, and this is our number. Reply whenever it suits you.",
    ]);
    const missed = starterDraft('missed_call', 'Acme', links);
    expect(typeof missed !== 'string' && missed.buttons).toEqual([
      { type: 'phone', text: 'Call us', phone: NUMBER },
    ]);
    const follow = starterDraft('follow_up', 'Acme', links);
    expect(typeof follow !== 'string' && follow.buttons).toEqual([
      { type: 'url', text: 'See details', url: 'https://acme.example/{{1}}', example: 'details' },
    ]);
  });

  it("can't make the starters whose button has nowhere to go", () => {
    expect(starterDraft('missed_call', 'Acme', { website: null, phone: null })).toMatch(
      /call button/,
    );
    expect(starterDraft('follow_up', 'Acme', { website: null, phone: NUMBER })).toMatch(/website/);
  });
});

function telnyx(existing: string[] = []) {
  const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  const templates = new Map<string, Record<string, unknown>>();
  let seq = 0;
  const add = (name: string, category: string, components: unknown) => {
    seq += 1;
    const id = `01a22b0a-0000-7000-9000-${String(seq).padStart(12, '0')}`;
    templates.set(id, {
      id,
      record_type: 'whatsapp_message_template',
      template_id: String(8_000 + seq),
      name,
      category,
      language: 'en',
      status: 'PENDING',
      rejection_reason: 'NONE',
      components,
      whatsapp_business_account: { id: WABA },
    });
    return templates.get(id);
  };
  for (const name of existing) {
    const row = add(name, 'MARKETING', [{ type: 'BODY', text: 'Hello from WhatsApp Manager.' }]);
    if (row) row.status = 'APPROVED';
  }
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, path: url.pathname, body });
    if (url.pathname === '/v2/whatsapp/message_templates' && method === 'POST') {
      return reply(201, {
        data: add(String(body?.name), String(body?.category), body?.components),
      });
    }
    if (url.pathname === '/v2/whatsapp/message_templates' && method === 'GET') {
      return reply(200, { data: [...templates.values()], meta: { total_pages: 1 } });
    }
    throw new Error(`unexpected network call: ${method} ${url.pathname}`);
  }) as typeof fetch;
  return { impl, calls };
}

async function orgOf(cookie: string): Promise<string> {
  const body = (await (await get('/api/v1/me', cookie)).json()) as {
    data: { organization: { id: string } };
  };
  return body.data.organization.id;
}

async function liveWorkspace() {
  const cookie = await signUp(uniqueEmail('wa-start'), 'Owner Starters');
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

type Result = {
  key: string;
  name: string;
  outcome: string;
  message: string | null;
  template: { name: string; body: string; approvalStatus: string } | null;
};
type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };

async function request(cookie: string, body?: unknown) {
  const app = new OpenAPIHono<AppEnv>();
  app.use('/api/v1/*', requestDb, requestAuth, tenant());
  app.route('/', messageTemplates);
  const ctx = createExecutionContext();
  const response = await app.request(
    '/api/v1/messaging/templates/whatsapp/starters',
    body === undefined
      ? { headers: { cookie } }
      : {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
    liveEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

type Offer = {
  canAdd: boolean;
  connected: boolean;
  live: boolean;
  business: string;
  starters: {
    key: string;
    before: string;
    after: string;
    needs: string | null;
    present: boolean;
  }[];
};

describe('starter templates under a live WhatsApp sender', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the account first, skips a name it has, and sends the rest to Meta', async () => {
    const stub = telnyx(['hello']);
    vi.stubGlobal('fetch', stub.impl);
    const { cookie, orgId } = await liveWorkspace();
    const response = await request(cookie, {
      keys: ['hello', 'continue_chat', 'missed_call', 'follow_up'],
      business: 'Acme Dental',
      website: 'acme.example',
    });
    expect(response.status).toBe(200);
    const results = ((await response.json()) as Envelope<{ results: Result[] }>).data?.results;
    expect(results?.map((r) => [r.key, r.outcome])).toEqual([
      ['missed_call', 'added'],
      ['follow_up', 'added'],
      ['hello', 'skipped'],
      ['continue_chat', 'added'],
    ]);
    expect(results?.[2]?.message).toMatch(/already have a template called Hello or hello/);
    expect(results?.[0]?.template).toMatchObject({
      name: 'Missed call',
      approvalStatus: 'pending',
    });
    // The listing came before any submission, and only the three new ones were sent.
    expect(stub.calls[0]).toMatchObject({ method: 'GET' });
    const posts = stub.calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.body?.name)).toEqual(['missed_call', 'follow_up', 'continue_chat']);
    expect(posts[1]?.body?.components).toContainEqual({
      type: 'BUTTONS',
      buttons: [
        {
          type: 'URL',
          text: 'See details',
          url: 'https://acme.example/{{1}}',
          example: ['https://acme.example/details'],
        },
      ],
    });
    const rows = await withAppDb((db) =>
      withTenant(db, orgId, (tx) => tx.select().from(messageTemplate)),
    );
    expect(rows.map((r) => r.whatsappTemplateName).sort()).toEqual([
      'continue_chat',
      'follow_up',
      'hello',
      'missed_call',
    ]);
    const offer = ((await (await request(cookie)).json()) as Envelope<Offer>).data;
    expect(offer).toMatchObject({ canAdd: true, connected: true, live: true });
    expect(offer?.business).not.toBe('');
    expect(offer?.starters.every((s) => s.present)).toBe(true);
    const missed = offer?.starters[0];
    expect(`${missed?.before}Acme${missed?.after}`).toBe(
      'Hi, this is Acme. We saw a missed call from you on [when the call came in]. Tell us here what you need, or use the call button to try us again.',
    );
    expect(offer?.starters.map((s) => s.needs)).toEqual(['live', 'website', null, null]);
    expect(rows.find((r) => r.whatsappTemplateName === 'follow_up')?.body).toBe(
      'Hi {{first_name}}, thanks for talking with Acme Dental on {{2}}. The details we promised are behind the button below. Any questions, just reply to this message.',
    );
  });

  it('asks for what it needs with a plain reason, and only owners and admins can add them', async () => {
    const stub = telnyx();
    vi.stubGlobal('fetch', stub.impl);
    const { cookie, orgId } = await liveWorkspace();
    const noSite = await request(cookie, { keys: ['follow_up'], business: 'Acme', website: null });
    expect(noSite.status).toBe(400);
    expect(((await noSite.json()) as Envelope<unknown>).error?.message).toMatch(/website/);
    const braces = await request(cookie, { keys: ['hello'], business: 'Acme {{1}}' });
    expect(braces.status).toBe(400);
    const mate = await signUpTeammate(orgId);
    const denied = await request(mate.cookie, { keys: ['hello'], business: 'Acme' });
    expect(denied.status).toBe(403);
    const offer = ((await (await request(mate.cookie)).json()) as Envelope<Offer>).data;
    expect(offer).toMatchObject({ canAdd: false, connected: true });
    expect(offer?.starters.some((s) => s.present)).toBe(false);
    expect(stub.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });
});

describe('starter templates without a live number', () => {
  it('approves them at once in the sandbox, without the call button one', async () => {
    const cookie = await signUp(uniqueEmail('wa-start-sb'), 'Owner Sandbox Starters');
    const sandbox = await api('/api/v1/messaging/sandbox', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ sms: 'approved', whatsapp: 'approved' }),
    });
    expect(sandbox.status).toBe(200);
    const response = await api('/api/v1/messaging/templates/whatsapp/starters', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ keys: ['missed_call', 'hello'], business: 'Acme' }),
    });
    expect(response.status).toBe(200);
    const results = ((await response.json()) as Envelope<{ results: Result[] }>).data?.results;
    expect(results?.map((r) => [r.key, r.outcome])).toEqual([
      ['missed_call', 'failed'],
      ['hello', 'added'],
    ]);
    expect(results?.[0]?.message).toMatch(/live WhatsApp number/);
    expect(results?.[1]?.template?.approvalStatus).toBe('approved');
  });

  it('asks for a WhatsApp number first when there is none', async () => {
    const cookie = await signUp(uniqueEmail('wa-start-none'), 'Owner None Starters');
    const response = await api('/api/v1/messaging/templates/whatsapp/starters', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ keys: ['hello'], business: 'Acme' }),
    });
    expect(response.status).toBe(409);
  });
});
