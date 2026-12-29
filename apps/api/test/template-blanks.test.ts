import { env } from 'cloudflare:workers';
import { channelConnection, message, messageTemplate, withTenant } from '@knoqra/db';
import {
  type AuthorizedWhatsAppRequest,
  type MessagingProvider,
  TelnyxMessagingError,
} from '@knoqra/providers';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { previewTemplate, sendMessage } from '../src/messaging/send';
import { templateBlanks, templateParts } from '../src/messaging/template-fields';
import { credit, ensureWallet } from '../src/services/ledger';
import { api, get, post, signUp, uniqueEmail, withAppDb } from './helpers';

/**
 * WhatsApp templates read from Meta with Meta's numbered blanks (`{{1}}`), a header blank or a URL
 * button blank: the person sending types each value, the API checks them, renders the body for the
 * timeline and sends Telnyx the matching parameters.
 *
 * Test-only: as in send-live-failures.test.ts, a `telnyx` sender is marked live by wrapping
 * `senderFor` and `toSender`; the provider itself is always the stub passed through
 * `SendDeps.provider`, so nothing reaches Telnyx.
 */
vi.mock('../src/messaging/senders', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/messaging/senders')>();
  return {
    ...mod,
    senderFor: async (...args: Parameters<typeof mod.senderFor>) => {
      const sender = await mod.senderFor(...args);
      return sender?.provider === 'telnyx' ? { ...sender, liveEnabled: true } : sender;
    },
    toSender: (...args: Parameters<typeof mod.toSender>) => {
      const sender = mod.toSender(...args);
      return sender.provider === 'telnyx' ? { ...sender, liveEnabled: true } : sender;
    },
  };
});

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };

interface Org {
  cookie: string;
  orgId: string;
  userId: string;
}

const phoneSeq = new Map<string, number>();
const nextPhone = (org: Org) => {
  const n = (phoneSeq.get(org.orgId) ?? 99) + 1;
  if (n > 199) throw new Error('out of 555-01xx test numbers');
  phoneSeq.set(org.orgId, n);
  return `+1202555${String(n).padStart(4, '0')}`;
};

function put(path: string, cookie: string, body: unknown) {
  return api(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
}

async function newOrg(label: string): Promise<Org> {
  const cookie = await signUp(uniqueEmail(label), `Owner ${label}`);
  const me = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    user: { id: string };
    organization: { id: string };
  }>;
  if (!me.data) throw new Error('no active organization');
  return { cookie, orgId: me.data.organization.id, userId: me.data.user.id };
}

/** An org whose WhatsApp sender is an approved `telnyx` connection, with credit. */
async function telnyxWhatsAppOrg(label: string): Promise<Org> {
  const org = await newOrg(label);
  await withAppDb((db) =>
    withTenant(db, org.orgId, async (tx) => {
      await tx.insert(channelConnection).values({
        organizationId: org.orgId,
        channel: 'whatsapp',
        provider: 'telnyx',
        address: '+12025550199',
        registrationStatus: 'approved',
      });
      await ensureWallet(tx, org.orgId, { starterCredit: false });
      await credit(tx, {
        orgId: org.orgId,
        amountMicros: 10_000_000,
        note: 'Test: live messaging credit',
        idempotencyKey: 'test-template-blanks-credit',
        actorUserId: null,
      });
    }),
  );
  return org;
}

/** An org on the fake sandbox senders, both approved. */
async function sandboxOrg(label: string): Promise<Org> {
  const org = await newOrg(label);
  const r = await put('/api/v1/messaging/sandbox', org.cookie, {
    sms: 'approved',
    whatsapp: 'approved',
  });
  expect(r.status).toBe(200);
  return org;
}

async function thread(org: Org, name = 'Maya Okafor'): Promise<string> {
  const created = await post('/api/v1/contacts', org.cookie, {
    displayName: name,
    phone: nextPhone(org),
  });
  expect(created.status).toBe(201);
  const contactId = ((await created.json()) as Envelope<{ id: string }>).data?.id as string;
  const granted = await put(`/api/v1/contacts/${contactId}/permissions/whatsapp`, org.cookie, {
    status: 'granted',
    evidence: 'Agreed in person',
  });
  expect(granted.status).toBe(200);
  const conv = await post('/api/v1/conversations', org.cookie, { contactId, channel: 'whatsapp' });
  expect(conv.status).toBe(201);
  return ((await conv.json()) as Envelope<{ id: string }>).data?.id as string;
}

/** The owner's "testing" template as the sync imports it from Meta. */
const PAYMENT_BODY =
  'Reminder: Your scheduled payment for your {{1}} card ending in {{2}} is scheduled for {{3}}. Thank you.';
const PAYMENT_COMPONENTS = [
  {
    type: 'BODY',
    text: PAYMENT_BODY,
    example: { body_text: [['Visa', '1234', 'December 9']] },
  },
];

/** The owner's "knoqra_button_check" template: body blanks, a URL button blank and a quick reply. */
const CHECK_BODY = 'Hi {{1}}, the setup check you asked for on {{2}} is finished.';
const checkComponents = (buttons: unknown[]) => [
  {
    type: 'BODY',
    text: CHECK_BODY,
    example: { body_text: [['Maya', 'Monday']] },
  },
  { type: 'BUTTONS', buttons },
];
const URL_BUTTON = {
  type: 'URL',
  text: 'Open the check',
  url: 'https://knoqra.app/{{1}}',
  example: ['https://knoqra.app/checks/abc123'],
};
const QUICK_REPLY = { type: 'QUICK_REPLY', text: 'Thanks' };
/** Meta's shapes for parts KNOQRA can't fill in, which have no braces at all. */
const COPY_CODE_BUTTON = { type: 'COPY_CODE', text: 'Copy offer code', example: ['SAVE20'] };
const OTP_BUTTON = { type: 'OTP', otp_type: 'COPY_CODE', text: 'Copy code' };

let seq = 0;
/** A Meta template row as the sync stores it: approved, linked, its Meta body read-only. */
async function metaTemplate(org: Org, body: string, components: unknown[]): Promise<string> {
  seq += 1;
  const [row] = await withAppDb((db) =>
    withTenant(db, org.orgId, (tx) =>
      tx
        .insert(messageTemplate)
        .values({
          organizationId: org.orgId,
          name: `meta_${seq}`,
          channel: 'whatsapp',
          body,
          approvalStatus: 'approved',
          whatsappTemplateName: `meta_${seq}`,
          whatsappLanguage: 'en_US',
          whatsappStatus: 'APPROVED',
          whatsappComponents: components,
          providerTemplateId: crypto.randomUUID(),
        })
        .returning(),
    ),
  );
  return row?.id as string;
}

function recordingProvider() {
  const calls: AuthorizedWhatsAppRequest[] = [];
  const provider: MessagingProvider = {
    async sendSms() {
      throw new Error('unexpected SMS send');
    },
    async sendWhatsApp(input) {
      calls.push(input);
      return { providerMessageId: `telnyx_${crypto.randomUUID()}`, state: 'queued' };
    },
  };
  return { provider, calls };
}

const tenantOf = (org: Org) => ({ orgId: org.orgId, userId: org.userId, role: 'owner' });

function sendTemplate(
  org: Org,
  provider: MessagingProvider,
  conversationId: string,
  templateId: string,
  templateFields?: Record<string, string>,
) {
  return withAppDb((db) =>
    sendMessage({ db, env, tenant: tenantOf(org), provider }, conversationId, {
      clientMessageId: crypto.randomUUID(),
      templateId,
      ...(templateFields ? { templateFields } : {}),
    }),
  );
}

const refusal = (message: string) => ({
  kind: 'error',
  status: 422,
  code: 'validation_error',
  message,
});

describe('numbered-blank templates through a live telnyx sender', () => {
  let org: Org;

  beforeAll(async () => {
    org = await telnyxWhatsAppOrg('tpl-blanks');
  });

  it('has a template whose send failed read from Meta again on the next sync run', async () => {
    const cv = await thread(org);
    const body = 'Your table is ready.';
    const tpl = await metaTemplate(org, body, [{ type: 'BODY', text: body }]);
    const syncedAt = new Date();
    await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx
          .update(messageTemplate)
          .set({ whatsappSyncedAt: syncedAt })
          .where(eq(messageTemplate.id, tpl)),
      ),
    );
    const refusing: MessagingProvider = {
      async sendSms() {
        throw new Error('unexpected SMS send');
      },
      async sendWhatsApp() {
        throw new TelnyxMessagingError(400, '40008');
      },
    };
    const result = await sendTemplate(org, refusing, cv, tpl);
    expect(result.kind).toBe('created');
    const [sent] = await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx.select().from(message).where(eq(message.templateId, tpl)),
      ),
    );
    expect(sent?.status).toBe('failed');
    const [row] = await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx.select().from(messageTemplate).where(eq(messageTemplate.id, tpl)),
      ),
    );
    expect(row?.whatsappSyncedAt).toBeNull();
  });

  it('keeps the header, footer and buttons it sent on the message and in the thread', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([URL_BUTTON, QUICK_REPLY]));
    const { provider } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': 'checks/abc123',
    });
    const parts = {
      header: null,
      footer: null,
      buttons: [
        { type: 'url', text: 'Open the check', url: 'https://knoqra.app/checks/abc123' },
        { type: 'quick_reply', text: 'Thanks' },
      ],
    };
    expect(result.kind === 'created' ? result.message.templateParts : null).toEqual(parts);
    const items = (await (
      await get(`/api/v1/conversations/${cv}/items`, org.cookie)
    ).json()) as Envelope<{
      items: { kind: string; message?: { templateParts: unknown } }[];
    }>;
    const sent = items.data?.items.find((i) => i.kind === 'message');
    expect(sent?.message?.templateParts).toEqual(parts);
  });

  it('refuses a send with no values (an older client) clearly, without calling Telnyx', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, PAYMENT_BODY, PAYMENT_COMPONENTS);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl);
    expect(result).toEqual(
      refusal(
        'This template has blanks to fill in. Update the KNOQRA app, or send it from KNOQRA on the web.',
      ),
    );
    expect(calls).toHaveLength(0);
  });

  it('renders the body with the values and sends the body parameters in order', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, PAYMENT_BODY, PAYMENT_COMPONENTS);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.2': '4242',
      'body.1': 'Visa',
      'body.3': 'December 9',
    });
    if (result.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(result.message.body).toBe(
      'Reminder: Your scheduled payment for your Visa card ending in 4242 is scheduled for December 9. Thank you.',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.template).toEqual({
      name: expect.stringMatching(/^meta_/),
      language: 'en_US',
      parameters: ['Visa', '4242', 'December 9'],
    });
    const [stored] = await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx.select().from(message).where(eq(message.id, result.message.id)),
      ),
    );
    expect(stored?.body).toBe(result.message.body);
  });

  it('sends a URL button value with its button index; a quick reply needs none', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([QUICK_REPLY, URL_BUTTON]));
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.1': 'checks/xyz789',
    });
    if (result.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(result.message.body).toBe(
      'Hi Maya, the setup check you asked for on Monday is finished.',
    );
    expect(calls[0]?.template).toEqual({
      name: expect.stringMatching(/^meta_/),
      language: 'en_US',
      parameters: ['Maya', 'Monday'],
      buttons: [{ index: 1, parameters: ['checks/xyz789'] }],
    });
  });

  it('sends a header blank as a header parameter', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, 'Your order ships today.', [
      {
        type: 'HEADER',
        format: 'TEXT',
        text: 'Order {{1}}',
        example: { header_text: ['A-100'] },
      },
      { type: 'BODY', text: 'Your order ships today.' },
    ]);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, { 'header.1': 'B-200' });
    if (result.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(result.message.body).toBe('Your order ships today.');
    expect(calls[0]?.template).toEqual({
      name: expect.stringMatching(/^meta_/),
      language: 'en_US',
      parameters: [],
      headerParameters: ['B-200'],
    });
  });

  it.each([
    [{ 'body.1': 'Visa', 'body.2': '4242' }, 'Fill in blank 3 of the message.'],
    [{ 'body.1': 'Visa', 'body.2': '   ', 'body.3': 'x' }, 'Fill in blank 2 of the message.'],
    [
      { 'body.1': 'x'.repeat(1025), 'body.2': '4242', 'body.3': 'x' },
      'Blank 1 of the message can be at most 1024 characters.',
    ],
    [
      { 'body.1': 'Visa\nGold', 'body.2': '4242', 'body.3': 'x' },
      "Blank 1 of the message can't have line breaks or tabs.",
    ],
    [
      { 'body.1': 'Visa     Gold', 'body.2': '4242', 'body.3': 'x' },
      "Blank 1 of the message can't have more than 4 spaces in a row.",
    ],
    [
      { 'body.1': 'Visa\u0000', 'body.2': '4242', 'body.3': 'x' },
      "Blank 1 of the message has characters that can't be sent.",
    ],
    [
      { 'body.1': 'Visa', 'body.2': '4242', 'body.3': 'x', 'body.4': 'extra' },
      "These values don't match this template's blanks. Pick the template again.",
    ],
  ])('refuses invalid body values %#', async (fields, text) => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, PAYMENT_BODY, PAYMENT_COMPONENTS);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, fields);
    expect(result).toEqual(refusal(text));
    expect(calls).toHaveLength(0);
  });

  const MOVES = "The link of the button can't change where the link goes.";
  it.each([
    [
      'a tab',
      'https://knoqra.app/{{1}}',
      'checks/a\tb',
      "The link of the button can't have line breaks or tabs.",
    ],
    [
      'a space',
      'https://knoqra.app/{{1}}',
      'checks/a b',
      "The link of the button can't have spaces.",
    ],
    ['a dot-dot segment', 'https://knoqra.app/r/{{1}}', '../admin', MOVES],
    ['an encoded slash', 'https://knoqra.app/r/{{1}}', '..%2Fadmin', MOVES],
    ['encoded dots', 'https://knoqra.app/r/{{1}}', '%2e%2e/admin', MOVES],
    ['a backslash', 'https://knoqra.app/r/{{1}}', '..\\admin', MOVES],
    ['a longer host', 'https://knoqra.app{{1}}', '.evil.example', MOVES],
    ['a user-info host swap', 'https://knoqra.app{{1}}', '@evil.example', MOVES],
    [
      'a bare percent sign',
      'https://knoqra.app/{{1}}',
      '50%off',
      "The link of the button has a % sign that isn't part of a web address code.",
    ],
    [
      'a link over 2000 characters',
      'https://knoqra.app/{{1}}',
      'x'.repeat(2000),
      'The link of the button can be at most 1981 characters.',
    ],
  ])('refuses a URL button value with %s', async (_label, url, value, text) => {
    const cv = await thread(org);
    const tpl = await metaTemplate(
      org,
      CHECK_BODY,
      checkComponents([{ ...URL_BUTTON, url, text: 'button' }, QUICK_REPLY]),
    );
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': value,
    });
    expect(result).toEqual(refusal(text.replace('the button', 'the "button" button')));
    expect(calls).toHaveLength(0);
  });

  it('accepts a URL button value that keeps the link under its path, with a query', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(
      org,
      CHECK_BODY,
      checkComponents([{ ...URL_BUTTON, url: 'https://knoqra.app/r/{{1}}' }]),
    );
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': 'abc-123?ref=wa',
    });
    if (result.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(calls[0]?.template?.buttons).toEqual([{ index: 0, parameters: ['abc-123?ref=wa'] }]);
  });

  it("keeps refusing a blank KNOQRA can't fill (a copy-code button) with the old copy", async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, 'Use code {{1}} today.', [
      { type: 'BODY', text: 'Use code {{1}} today.', example: { body_text: [['SAVE10']] } },
      {
        type: 'BUTTONS',
        buttons: [{ type: 'COPY_CODE', text: 'Copy offer code', example: ['SAVE20'] }],
      },
    ]);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'SAVE10',
      'button.0': 'SAVE10',
    });
    expect(result).toEqual(
      refusal("This template has blanks KNOQRA can't fill in yet. Use another template for now."),
    );
    expect(calls).toHaveLength(0);
  });

  it.each([
    [
      'an image header',
      [
        {
          type: 'HEADER',
          format: 'IMAGE',
          example: { header_handle: ['https://x.example/a.png'] },
        },
      ],
    ],
    ['a copy-code button', [{ type: 'BUTTONS', buttons: [COPY_CODE_BUTTON] }]],
    ['a one-time code button', [{ type: 'BUTTONS', buttons: [OTP_BUTTON] }]],
  ])("refuses numbered blanks next to %s, which KNOQRA can't fill in", async (_name, parts) => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, 'Code {{1}}', [
      ...parts.filter((p) => p.type === 'HEADER'),
      { type: 'BODY', text: 'Code {{1}}' },
      ...parts.filter((p) => p.type !== 'HEADER'),
    ]);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, { 'body.1': '123' });
    expect(result).toEqual(
      refusal("This template has blanks KNOQRA can't fill in yet. Use another template for now."),
    );
    expect(calls).toHaveLength(0);
  });

  it('takes the end of the link when the whole link is pasted into a button blank', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([URL_BUTTON]));
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': 'https://knoqra.app/pricing',
    });
    if (result.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(calls[0]?.template?.buttons).toEqual([{ index: 0, parameters: ['pricing'] }]);
  });

  it.each([
    ['http instead of https', 'https://knoqra.app/{{1}}', 'http://knoqra.app/x', 'x'],
    ['capital letters', 'https://knoqra.app/{{1}}', 'HTTPS://KNOQRA.APP/x', 'x'],
    ['a www host', 'https://knoqra.app/{{1}}', 'https://www.knoqra.app/x', 'x'],
    ['no www where the link has one', 'https://www.knoqra.app/{{1}}', 'https://knoqra.app/x', 'x'],
    [
      'a query and a fragment',
      'https://knoqra.app/r/{{1}}',
      'http://knoqra.app/r/abc?ref=wa#top',
      'abc?ref=wa#top',
    ],
    ['a link with no path after the host', 'https://knoqra.app{{1}}', 'http://knoqra.app/x', '/x'],
    ['a plain end of the link', 'https://knoqra.app/{{1}}', 'checks/x', 'checks/x'],
  ])('takes the end of a whole link pasted with %s', async (_label, url, value, sent) => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([{ ...URL_BUTTON, url }]));
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': value,
    });
    if (result.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(calls[0]?.template?.buttons).toEqual([{ index: 0, parameters: [sent] }]);
  });

  it.each([
    ['the link with no scheme', 'https://knoqra.app/{{1}}', 'knoqra.app/x'],
    ['the link with no scheme and www', 'https://knoqra.app/{{1}}', 'www.knoqra.app/x'],
    ['a link to another host', 'https://knoqra.app/{{1}}', 'https://evil.example/x'],
    ['a link to a longer host', 'https://knoqra.app/{{1}}', 'https://knoqra.app.evil.example/x'],
    ['a link to another path', 'https://knoqra.app/r/{{1}}', 'https://knoqra.app/other/x'],
  ])('refuses a pasted whole link with %s', async (_label, url, value) => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([{ ...URL_BUTTON, url }]));
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': value,
    });
    expect(result).toEqual(
      refusal(
        `The link of the "Open the check" button: paste only the part after ${url.slice(0, url.indexOf('{{'))}`,
      ),
    );
    expect(calls).toHaveLength(0);
  });

  it('keeps named-placeholder templates as they were, and refuses values they have no blank for', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, 'Hi {{first_name}}', [{ type: 'BODY', text: 'Hi {{1}}' }]);
    const { provider, calls } = recordingProvider();
    const sent = await sendTemplate(org, provider, cv, tpl);
    if (sent.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(sent)}`);
    expect(sent.message.body).toBe('Hi Maya');
    expect(calls[0]?.template).toEqual({
      name: expect.stringMatching(/^meta_/),
      language: 'en_US',
      parameters: ['Maya'],
    });
    const extra = await sendTemplate(org, provider, cv, tpl, { 'body.1': 'x' });
    expect(extra).toEqual(
      refusal("These values don't match this template's blanks. Pick the template again."),
    );
    expect(calls).toHaveLength(1);
  });
  it('fills named fields from the contact when the only blanks are in the header or a button', async () => {
    // A KNOQRA template linked to a Meta template by name keeps its named fields in the stored
    // body, while Meta's components carry a header blank and a URL button blank.
    const cv = await thread(org);
    const tpl = await metaTemplate(org, 'Hi {{first_name}}, your order is ready.', [
      {
        type: 'HEADER',
        format: 'TEXT',
        text: 'Order {{1}}',
        example: { header_text: ['A-100'] },
      },
      { type: 'BODY', text: 'Hi {{1}}, your order is ready.' },
      { type: 'BUTTONS', buttons: [URL_BUTTON] },
    ]);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, {
      'header.1': 'B-200',
      'button.0': 'orders/b200',
    });
    if (result.kind !== 'created') throw new Error(`unexpected ${JSON.stringify(result)}`);
    expect(result.message.body).toBe('Hi Maya, your order is ready.');
    expect(calls[0]?.template).toEqual({
      name: expect.stringMatching(/^meta_/),
      language: 'en_US',
      parameters: ['Maya'],
      headerParameters: ['B-200'],
      buttons: [{ index: 0, parameters: ['orders/b200'] }],
    });
    const [stored] = await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx.select().from(message).where(eq(message.id, result.message.id)),
      ),
    );
    expect(stored?.body).toBe('Hi Maya, your order is ready.');
  });

  it("refuses a named field the contact doesn't have, even when the blanks are filled", async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, 'Hi {{first_name}} from {{company}}.', [
      { type: 'BODY', text: 'Hi {{1}} from {{2}}.' },
      { type: 'BUTTONS', buttons: [URL_BUTTON] },
    ]);
    const { provider, calls } = recordingProvider();
    const result = await sendTemplate(org, provider, cv, tpl, { 'button.0': 'orders/b200' });
    expect(result).toEqual(
      refusal("This template needs {{company}}, which this contact doesn't have."),
    );
    expect(calls).toHaveLength(0);
  });
});

describe('previewTemplate', () => {
  let org: Org;

  beforeAll(async () => {
    org = await telnyxWhatsAppOrg('tpl-preview');
  });

  const preview = (cv: string, templateId: string, templateFields?: Record<string, string>) =>
    withAppDb((db) =>
      previewTemplate(
        { db, env, tenant: tenantOf(org), provider: recordingProvider().provider },
        cv,
        {
          templateId,
          ...(templateFields ? { templateFields } : {}),
        },
      ),
    );

  it('shows the message a send would make, its links and its price, and writes nothing', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([URL_BUTTON, QUICK_REPLY]));
    const result = await preview(cv, tpl, {
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': 'checks/abc123',
    });
    expect(result).toEqual({
      kind: 'preview',
      preview: {
        body: 'Hi Maya, the setup check you asked for on Monday is finished.',
        parts: {
          header: null,
          footer: null,
          buttons: [
            { type: 'url', text: 'Open the check', url: 'https://knoqra.app/checks/abc123' },
            { type: 'quick_reply', text: 'Thanks' },
          ],
        },
        priceMicros: 50_000,
        mayBeIncluded: false,
      },
    });
    const stored = await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx.select().from(message).where(eq(message.templateId, tpl)),
      ),
    );
    expect(stored).toEqual([]);
  });

  it('refuses a missing value with the words a send would use', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([QUICK_REPLY]));
    expect(await preview(cv, tpl, { 'body.1': 'Maya', 'body.2': '' })).toEqual(
      refusal('Fill in blank 2 of the message.'),
    );
  });
});

describe('a template send that carries the price it was shown', () => {
  let org: Org;

  beforeAll(async () => {
    org = await telnyxWhatsAppOrg('tpl-expected-price');
  });

  const priced = (micros: number): typeof env => ({
    ...env,
    EXTENSIONS: [{ name: 'test', messagePricing: { price: () => micros } }],
  });

  const sendAt = (
    cv: string,
    templateId: string,
    provider: MessagingProvider,
    expected: number | undefined,
    withEnv: typeof env,
  ) =>
    withAppDb((db) =>
      sendMessage({ db, env: withEnv, tenant: tenantOf(org), provider }, cv, {
        clientMessageId: crypto.randomUUID(),
        templateId,
        ...(expected !== undefined ? { expectedPriceMicros: expected } : {}),
      }),
    );

  it('refuses with 409 when the price changed, holding and sending nothing', async () => {
    const cv = await thread(org);
    const body = 'Your table is ready.';
    const tpl = await metaTemplate(org, body, [{ type: 'BODY', text: body }]);
    const { provider, calls } = recordingProvider();
    // The Desk showed 15,000; by the send the price is 50,000.
    const result = await sendAt(cv, tpl, provider, 15_000, priced(50_000));
    expect(result).toEqual({
      kind: 'error',
      status: 409,
      code: 'price_changed',
      message: 'The price changed. Check the new price.',
    });
    expect(calls).toHaveLength(0);
    const stored = await withAppDb((db) =>
      withTenant(db, org.orgId, (tx) =>
        tx.select().from(message).where(eq(message.templateId, tpl)),
      ),
    );
    expect(stored).toEqual([]);
  });

  it('sends when the price is the one shown, and keeps sending without one', async () => {
    const cv = await thread(org);
    const body = 'Your table is ready.';
    const tpl = await metaTemplate(org, body, [{ type: 'BODY', text: body }]);
    const { provider } = recordingProvider();
    expect((await sendAt(cv, tpl, provider, 15_000, priced(15_000))).kind).toBe('created');
    // A client that sends no price (the mobile app, the API) is held at the send's own price.
    expect((await sendAt(cv, tpl, provider, undefined, priced(50_000))).kind).toBe('created');
  });
});

describe('template blanks through the routes', () => {
  let org: Org;

  beforeAll(async () => {
    org = await sandboxOrg('tpl-blanks-route');
  });

  it('lists the blanks to fill in, with Meta examples and the link before a button blank', async () => {
    const tpl = await metaTemplate(org, CHECK_BODY, checkComponents([URL_BUTTON, QUICK_REPLY]));
    const r = await get('/api/v1/messaging/templates?channel=whatsapp', org.cookie);
    expect(r.status).toBe(200);
    const items = ((await r.json()) as Envelope<{ items: Array<Record<string, unknown>> }>).data
      ?.items;
    const row = items?.find((t) => t.id === tpl);
    expect(row).toMatchObject({
      needsFields: true,
      unsupportedFields: false,
      sendFields: [
        {
          key: 'body.1',
          part: 'body',
          label: 'Blank 1 of the message',
          example: 'Maya',
          maxLength: 1024,
          linkPrefix: null,
        },
        {
          key: 'body.2',
          part: 'body',
          label: 'Blank 2 of the message',
          example: 'Monday',
          maxLength: 1024,
          linkPrefix: null,
        },
        {
          key: 'button.0',
          part: 'button',
          label: 'The link of the "Open the check" button',
          example: 'checks/abc123',
          maxLength: 1981,
          linkPrefix: 'https://knoqra.app/',
        },
      ],
    });
  });

  it("lists no blanks to fill for numbered blanks next to a part KNOQRA can't fill in", async () => {
    const tpl = await metaTemplate(org, 'Code {{1}}', [
      { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['https://x.example/a.png'] } },
      { type: 'BODY', text: 'Code {{1}}' },
    ]);
    const r = await get('/api/v1/messaging/templates?channel=whatsapp', org.cookie);
    const items = ((await r.json()) as Envelope<{ items: Array<Record<string, unknown>> }>).data
      ?.items;
    expect(items?.find((t) => t.id === tpl)).toMatchObject({
      needsFields: true,
      unsupportedFields: true,
      sendFields: [],
    });
  });

  it('lists no blanks for a named-placeholder template', async () => {
    const created = await post('/api/v1/messaging/templates', org.cookie, {
      name: `Named ${crypto.randomUUID().slice(0, 8)}`,
      channel: 'whatsapp',
      body: 'Hi {{first_name}}',
    });
    expect(created.status).toBe(201);
    const data = ((await created.json()) as Envelope<Record<string, unknown>>).data;
    expect(data).toMatchObject({ needsFields: false, unsupportedFields: false, sendFields: [] });
  });

  it('lists only the header and button blanks for a template with named fields in its body', async () => {
    const tpl = await metaTemplate(org, 'Hi {{first_name}}, your order is ready.', [
      { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}', example: { header_text: ['A-100'] } },
      { type: 'BODY', text: 'Hi {{1}}, your order is ready.' },
    ]);
    const r = await get('/api/v1/messaging/templates?channel=whatsapp', org.cookie);
    const items = ((await r.json()) as Envelope<{ items: Array<Record<string, unknown>> }>).data
      ?.items;
    expect(items?.find((t) => t.id === tpl)).toMatchObject({
      needsFields: true,
      unsupportedFields: false,
      sendFields: [{ key: 'header.1', part: 'header', example: 'A-100' }],
    });
  });

  it('renders named fields with a header blank through the send route', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, 'Hi {{first_name}}, your order is ready.', [
      { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}', example: { header_text: ['A-100'] } },
      { type: 'BODY', text: 'Hi {{1}}, your order is ready.' },
    ]);
    const r = await post(`/api/v1/conversations/${cv}/messages`, org.cookie, {
      clientMessageId: crypto.randomUUID(),
      templateId: tpl,
      templateFields: { 'header.1': 'B-200' },
    });
    expect(r.status).toBe(201);
    expect(((await r.json()) as Envelope<{ body: string }>).data?.body).toBe(
      'Hi Maya, your order is ready.',
    );
  });

  it('accepts the values with the send request and renders the body', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, PAYMENT_BODY, PAYMENT_COMPONENTS);
    const r = await post(`/api/v1/conversations/${cv}/messages`, org.cookie, {
      clientMessageId: crypto.randomUUID(),
      templateId: tpl,
      templateFields: { 'body.1': 'Visa', 'body.2': '4242', 'body.3': 'December 9' },
    });
    expect(r.status).toBe(201);
    const body = ((await r.json()) as Envelope<{ body: string }>).data?.body;
    expect(body).toBe(
      'Reminder: Your scheduled payment for your Visa card ending in 4242 is scheduled for December 9. Thank you.',
    );
  });

  it('answers 422 with the reason when a value is missing', async () => {
    const cv = await thread(org);
    const tpl = await metaTemplate(org, PAYMENT_BODY, PAYMENT_COMPONENTS);
    const r = await post(`/api/v1/conversations/${cv}/messages`, org.cookie, {
      clientMessageId: crypto.randomUUID(),
      templateId: tpl,
      templateFields: { 'body.1': 'Visa', 'body.3': 'December 9' },
    });
    expect(r.status).toBe(422);
    const error = ((await r.json()) as Envelope<unknown>).error;
    expect(error).toMatchObject({
      code: 'validation_error',
      message: 'Fill in blank 2 of the message.',
    });
  });

  it('answers 400 for values without a template', async () => {
    const cv = await thread(org);
    const r = await post(`/api/v1/conversations/${cv}/messages`, org.cookie, {
      clientMessageId: crypto.randomUUID(),
      body: 'Hello',
      templateFields: { 'body.1': 'Visa' },
    });
    expect(r.status).toBe(400);
  });
});

describe('templateParts', () => {
  it('builds the header, footer and buttons the recipient sees, values filled in', () => {
    const components = [
      { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}' },
      { type: 'BODY', text: 'Your order is ready.' },
      { type: 'FOOTER', text: 'Reply STOP to opt out' },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+12025550100' },
          URL_BUTTON,
          COPY_CODE_BUTTON,
        ],
      },
    ];
    expect(
      templateParts(components, {
        headerParameters: ['42'],
        buttons: [{ index: 1, parameters: ['orders/42'] }],
      }),
    ).toEqual({
      header: { kind: 'text', text: 'Order 42' },
      footer: 'Reply STOP to opt out',
      buttons: [
        { type: 'phone', text: 'Call us', phone: '+12025550100' },
        { type: 'url', text: 'Open the check', url: 'https://knoqra.app/orders/42' },
        { type: 'other', text: 'Copy offer code' },
      ],
    });
  });

  it('names a media header by its kind, and is null with only a body', () => {
    expect(templateParts([{ type: 'HEADER', format: 'IMAGE' }], null)).toEqual({
      header: { kind: 'image' },
      footer: null,
      buttons: [],
    });
    expect(templateParts([{ type: 'BODY', text: 'Hi' }], null)).toBeNull();
    expect(templateParts(null, null)).toBeNull();
  });
});

describe('templateBlanks', () => {
  const body = (text = 'Code {{1}}') => ({ type: 'BODY', text });
  const unsupported = (components: unknown[], text = 'Code {{1}}') =>
    expect(templateBlanks(text, components).supported).toBe(false);

  it("marks numbered blanks next to a part KNOQRA can't fill in as unsupported", () => {
    for (const format of ['IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION']) {
      unsupported([{ type: 'HEADER', format, example: { header_handle: ['https://x'] } }, body()]);
    }
    unsupported([body(), { type: 'BUTTONS', buttons: [COPY_CODE_BUTTON] }]);
    unsupported([body(), { type: 'BUTTONS', buttons: [OTP_BUTTON] }]);
    unsupported([body(), { type: 'BUTTONS', buttons: [{ type: 'CATALOG', text: 'View' }] }]);
    unsupported([body(), { type: 'BUTTONS', buttons: [{ type: 'FLOW', text: 'Book' }] }]);
    unsupported([body(), { type: 'CAROUSEL', cards: [] }]);
    // A header or button blank counts as well as a body blank.
    unsupported([body('Hi'), { type: 'BUTTONS', buttons: [URL_BUTTON, COPY_CODE_BUTTON] }], 'Hi');
  });

  it('keeps the parts that need no value supported', () => {
    const blanks = templateBlanks('Code {{1}}', [
      { type: 'HEADER', format: 'TEXT', text: 'Your code' },
      body(),
      { type: 'FOOTER', text: 'Thanks' },
      {
        type: 'BUTTONS',
        buttons: [
          QUICK_REPLY,
          { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+12025550100' },
          { type: 'URL', text: 'Site', url: 'https://knoqra.app/' },
          URL_BUTTON,
        ],
      },
    ]);
    expect(blanks.supported).toBe(true);
    expect(blanks.fields.map((f) => f.key)).toEqual(['body.1', 'button.3']);
  });

  it('leaves a template with nothing to fill in as it was before blanks could be filled', () => {
    // Such a template could be sent before; only one with blanks to fill in is checked strictly.
    expect(
      templateBlanks('Your order ships today.', [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['https://x'] } },
        body('Your order ships today.'),
      ]),
    ).toEqual({ fields: [], supported: true });
  });
});
