import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  classifyTelnyxError,
  TelnyxMessagingError,
  TelnyxTemplateError,
  templateRefusalDetail,
} from './messaging-errors';
import { sendsKeyTo, TelnyxMessagingProvider } from './messaging-provider';

const API_KEY = 'KEY_FAKE_0000000000000000';
const BASE = 'https://api.telnyx.com/v2';
const OUR = '+12025550100';
const CONTACT = '+12025550123';
const IDEMPOTENCY_KEY = 'msg_0123456789abcdef0123456789abcdef';

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../test/fixtures/telnyx/messaging/${name}.json`, import.meta.url),
      'utf8',
    ),
  );

type Call = { url: string; method: string; headers: Headers; body: unknown };

/** An injected fetch that answers every request with `respond`. It never reaches the network. */
function stubFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return respond();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const provider = (fetchImpl: typeof fetch) =>
  new TelnyxMessagingProvider({ apiKey: API_KEY, fetch: fetchImpl });

const sms = { orgId: 'org_1', from: OUR, to: CONTACT, idempotencyKey: IDEMPOTENCY_KEY };

async function thrown(promise: Promise<unknown>): Promise<TelnyxMessagingError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TelnyxMessagingError) return error;
    throw error;
  }
  throw new Error('expected a TelnyxMessagingError');
}

describe('TelnyxMessagingProvider.sendSms', () => {
  it('POSTs /messages with from, to and text, and the bearer key', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-sms-response')));
    await provider(fetchImpl).sendSms({ ...sms, body: 'Hello, World!' });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe(`${BASE}/messages`);
    expect(call?.method).toBe('POST');
    expect(call?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(call?.headers.get('content-type')).toBe('application/json');
    expect(call?.headers.get('idempotency-key')).toBe(IDEMPOTENCY_KEY);
    expect(call?.body).toEqual({ from: OUR, to: CONTACT, text: 'Hello, World!' });
  });

  it('returns data.id as the provider message id', async () => {
    const { fetchImpl } = stubFetch(json(200, fixture('send-sms-response')));
    const result = await provider(fetchImpl).sendSms({ ...sms, body: 'Hello, World!' });
    expect(result).toEqual({
      providerMessageId: '40385f64-5717-4562-b3fc-2c963f66afa6',
      state: 'queued',
    });
  });

  it('honours a custom apiBase', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-sms-response')));
    const p = new TelnyxMessagingProvider({
      apiKey: API_KEY,
      fetch: fetchImpl,
      apiBase: 'https://telnyx.example.test/v2',
    });
    await p.sendSms({ ...sms, body: 'hi' });
    expect(calls[0]?.url).toBe('https://telnyx.example.test/v2/messages');
  });

  it('omits an idempotency key that Telnyx would reject', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-sms-response')));
    await provider(fetchImpl).sendSms({ ...sms, idempotencyKey: 'not valid!', body: 'hi' });
    expect(calls[0]?.headers.has('idempotency-key')).toBe(false);
  });
});

describe('TelnyxMessagingProvider.sendWhatsApp', () => {
  it('POSTs /messages/whatsapp with a free-text body', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      body: 'Thanks for reaching out! How can we help?',
    });
    const call = calls[0];
    expect(call?.url).toBe(`${BASE}/messages/whatsapp`);
    expect(call?.method).toBe('POST');
    expect(call?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(call?.headers.get('idempotency-key')).toBe(IDEMPOTENCY_KEY);
    expect(call?.body).toEqual(fixture('send-whatsapp-text-request'));
  });

  it('sends a template with its body parameters in order', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      body: 'Hi John, order ORD-12345 is confirmed.',
      templateId: 'tpl_0123456789abcdef0123456789abcdef',
      template: {
        name: 'order_confirmation',
        language: 'en_US',
        parameters: ['John', 'ORD-12345'],
      },
    });
    expect(calls[0]?.url).toBe(`${BASE}/messages/whatsapp`);
    expect(calls[0]?.body).toEqual(fixture('send-whatsapp-template-request'));
  });

  it('sends header, body and URL button parameters in the shape Telnyx expects', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      template: {
        name: 'knoqra_button_check',
        language: 'en_US',
        parameters: ['Maya', 'Monday'],
        headerParameters: ['A-100'],
        buttons: [{ index: 1, parameters: ['checks/xyz789'] }],
      },
    });
    expect(calls[0]?.body).toEqual({
      from: OUR,
      to: CONTACT,
      whatsapp_message: {
        type: 'template',
        template: {
          name: 'knoqra_button_check',
          language: { policy: 'deterministic', code: 'en_US' },
          components: [
            { type: 'header', parameters: [{ type: 'text', text: 'A-100' }] },
            {
              type: 'body',
              parameters: [
                { type: 'text', text: 'Maya' },
                { type: 'text', text: 'Monday' },
              ],
            },
            {
              type: 'button',
              sub_type: 'url',
              index: 1,
              parameters: [{ type: 'text', text: 'checks/xyz789' }],
            },
          ],
        },
      },
    });
  });

  it('sends only the button component for a template whose only blank is in a button', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      template: {
        name: 'link_only',
        language: 'en',
        parameters: [],
        buttons: [{ index: 0, parameters: ['abc'] }],
      },
    });
    expect(calls[0]?.body).toMatchObject({
      whatsapp_message: {
        template: {
          components: [
            {
              type: 'button',
              sub_type: 'url',
              index: 0,
              parameters: [{ type: 'text', text: 'abc' }],
            },
          ],
        },
      },
    });
  });

  it('omits components for a template without parameters', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      template: { name: 'hello_world', language: 'en_US', parameters: [] },
    });
    expect(calls[0]?.body).toEqual({
      from: OUR,
      to: CONTACT,
      whatsapp_message: {
        type: 'template',
        template: { name: 'hello_world', language: { policy: 'deterministic', code: 'en_US' } },
      },
    });
  });

  it('returns data.id as the provider message id', async () => {
    const { fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    const result = await provider(fetchImpl).sendWhatsApp({ ...sms, body: 'hi' });
    expect(result).toEqual({
      providerMessageId: '4031938e-60e4-4235-a8dd-0b1c55a23e7a',
      state: 'queued',
    });
  });

  it('refuses a send with neither a body nor a template, without calling Telnyx', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await expect(provider(fetchImpl).sendWhatsApp({ ...sms })).rejects.toThrow(
      'WhatsApp send needs a body, a file or a template',
    );
    expect(calls).toHaveLength(0);
  });
});

describe('TelnyxMessagingProvider WhatsApp media, replies and reactions', () => {
  const LINK = 'https://api.example.test/api/media/ma_1?o=org_1&e=1&s=sig';

  it('sends an image by link with the body as its caption', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      body: 'The new part',
      media: { kind: 'image', link: LINK },
    });
    expect(calls[0]?.url).toBe(`${BASE}/messages/whatsapp`);
    expect(calls[0]?.body).toEqual({
      from: OUR,
      to: CONTACT,
      whatsapp_message: { type: 'image', image: { link: LINK, caption: 'The new part' } },
    });
  });

  it('sends a voice note as audio with voice: true and never a caption', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      body: 'ignored',
      media: { kind: 'voice', link: LINK },
    });
    expect(calls[0]?.body).toMatchObject({
      whatsapp_message: { type: 'audio', audio: { link: LINK, voice: true } },
    });
    expect(JSON.stringify(calls[0]?.body)).not.toContain('caption');
  });

  it('sends a document with its file name', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      media: { kind: 'document', link: LINK, fileName: 'quote.pdf' },
    });
    expect(calls[0]?.body).toMatchObject({
      whatsapp_message: { type: 'document', document: { link: LINK, filename: 'quote.pdf' } },
    });
  });

  it('cuts a caption to 1024 bytes without splitting a character', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({
      ...sms,
      body: 'é'.repeat(600),
      media: { kind: 'video', link: LINK },
    });
    const sent = calls[0]?.body as { whatsapp_message: { video: { caption: string } } };
    const caption = sent.whatsapp_message.video.caption;
    expect(new TextEncoder().encode(caption).length).toBe(1024);
  });

  it('quotes the replied-to message by its wamid', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    await provider(fetchImpl).sendWhatsApp({ ...sms, body: 'Yes', replyTo: 'wamid.ABC' });
    expect(calls[0]?.body).toMatchObject({
      whatsapp_message: {
        type: 'text',
        text: { body: 'Yes' },
        context: { message_id: 'wamid.ABC' },
      },
    });
  });

  it('sends a reaction to a wamid', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, fixture('send-whatsapp-response')));
    const sent = await provider(fetchImpl).sendWhatsAppReaction({
      ...sms,
      targetChannelMessageId: 'wamid.ABC',
      emoji: '👍',
    });
    expect(sent.providerMessageId).toBeTruthy();
    expect(calls[0]?.headers.get('idempotency-key')).toBe(IDEMPOTENCY_KEY);
    expect(calls[0]?.body).toEqual({
      from: OUR,
      to: CONTACT,
      whatsapp_message: { type: 'reaction', reaction: { message_id: 'wamid.ABC', emoji: '👍' } },
    });
  });
});

describe('TelnyxMessagingProvider.fetchWhatsAppMedia', () => {
  const bytes = () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'content-length': '3' },
    });

  it('downloads a Telnyx-hosted URL with the bearer key', async () => {
    const { calls, fetchImpl } = stubFetch(bytes);
    const media = await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://media.telnyx.com/x',
      maxBytes: 100,
    });
    expect(calls[0]?.url).toBe('https://media.telnyx.com/x');
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(media.contentType).toBe('image/jpeg');
    expect(media.size).toBe(3);
    expect(new Uint8Array(await new Response(media.body).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it('downloads by media id from /whatsapp/media/{number}/{id} when there is no URL', async () => {
    const { calls, fetchImpl } = stubFetch(bytes);
    await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      mediaId: '1330663939258924',
      maxBytes: 100,
    });
    expect(calls[0]?.url).toBe(`${BASE}/whatsapp/media/%2B12025550100/1330663939258924`);
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
  });

  it('downloads a URL on any other host without the key', async () => {
    const { calls, fetchImpl } = stubFetch(bytes);
    const media = await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://media.example.test/x',
      maxBytes: 100,
    });
    expect(calls[0]?.url).toBe('https://media.example.test/x');
    expect(calls[0]?.headers.has('authorization')).toBe(false);
    expect(media.size).toBe(3);
  });

  it('checks each redirect again: no key past a Telnyx host, no plain http', async () => {
    const answers = [
      () =>
        new Response(null, { status: 302, headers: { location: 'https://files.example.test/y' } }),
      bytes,
    ];
    const { calls, fetchImpl } = stubFetch(() => (answers.shift() ?? bytes)());
    const media = await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://media.telnyx.com/x',
      maxBytes: 100,
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://media.telnyx.com/x',
      'https://files.example.test/y',
    ]);
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(calls[1]?.headers.has('authorization')).toBe(false);
    expect(media.size).toBe(3);

    const toHttp = stubFetch(
      () => new Response(null, { status: 302, headers: { location: 'http://media.telnyx.com/y' } }),
    );
    const error = await thrown(
      provider(toHttp.fetchImpl).fetchWhatsAppMedia({
        businessNumber: OUR,
        url: 'https://media.telnyx.com/x',
        maxBytes: 100,
      }),
    );
    expect(error.code).toBe('invalid_media_reference');
    expect(toHttp.calls).toHaveLength(1);

    const loop = stubFetch(
      () =>
        new Response(null, { status: 302, headers: { location: 'https://media.telnyx.com/x' } }),
    );
    expect(
      (
        await thrown(
          provider(loop.fetchImpl).fetchWhatsAppMedia({
            businessNumber: OUR,
            url: 'https://media.telnyx.com/x',
            maxBytes: 100,
          }),
        )
      ).code,
    ).toBe('too_many_redirects');
    expect(loop.calls).toHaveLength(4);
  });

  it('never adds the key on a redirect: a link elsewhere cannot steer it to a Telnyx address', async () => {
    const answers = [
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://api.telnyx.com/v2/phone_numbers' },
        }),
      bytes,
    ];
    const { calls, fetchImpl } = stubFetch(() => (answers.shift() ?? bytes)());
    await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://cdn.example.test/a',
      maxBytes: 100,
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://cdn.example.test/a',
      'https://api.telnyx.com/v2/phone_numbers',
    ]);
    expect(calls.some((c) => c.headers.has('authorization'))).toBe(false);
  });

  it('keeps the key on the same origin and drops it for good at the first other origin', async () => {
    const answers = [
      () => new Response(null, { status: 302, headers: { location: '/v2/whatsapp/media/moved' } }),
      () =>
        new Response(null, {
          status: 302,
          headers: {
            location: 'https://us-central-1.telnyxcloudstorage.com/b/x?X-Amz-Signature=s',
          },
        }),
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://api.telnyx.com/v2/whatsapp/media/back' },
        }),
      bytes,
    ];
    const { calls, fetchImpl } = stubFetch(() => (answers.shift() ?? bytes)());
    await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      mediaId: 'm',
      maxBytes: 100,
    });
    expect(calls.map((c) => c.headers.has('authorization'))).toEqual([true, true, false, false]);
    expect(calls[1]?.url).toBe(`${BASE}/whatsapp/media/moved`);
  });

  it('tries the media id after a redirect it cannot follow', async () => {
    const answers = [() => new Response(null, { status: 302 }), bytes];
    const { calls, fetchImpl } = stubFetch(() => (answers.shift() ?? bytes)());
    await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://media.telnyx.com/x',
      mediaId: 'm4',
      maxBytes: 100,
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://media.telnyx.com/x',
      `${BASE}/whatsapp/media/%2B12025550100/m4`,
    ]);
    // With no media id, the bad redirect is the answer.
    const alone = stubFetch(() => new Response(null, { status: 302 }));
    const error = await thrown(
      provider(alone.fetchImpl).fetchWhatsAppMedia({
        businessNumber: OUR,
        url: 'https://media.telnyx.com/x',
        maxBytes: 100,
      }),
    );
    expect(error.code).toBe('bad_redirect');
  });

  it('tries the media id when a Telnyx-hosted link refuses or cannot be followed', async () => {
    const refusedAnswers = [json(403, { errors: [{ code: '403' }] }), bytes];
    const refused = stubFetch(() => (refusedAnswers.shift() ?? bytes)());
    await provider(refused.fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://media.telnyx.com/expired',
      mediaId: 'm1',
      maxBytes: 100,
    });
    expect(refused.calls.map((c) => c.url)).toEqual([
      'https://media.telnyx.com/expired',
      `${BASE}/whatsapp/media/%2B12025550100/m1`,
    ]);

    // A presigned storage link answers 400 to a request that also carries the key.
    const presignedAnswers = [json(400, { errors: [{ code: '400' }] }), bytes];
    const presigned = stubFetch(() => (presignedAnswers.shift() ?? bytes)());
    await provider(presigned.fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://us-central-1.telnyxcloudstorage.com/b/x?X-Amz-Signature=abc',
      mediaId: 'm4',
      maxBytes: 100,
    });
    expect(presigned.calls.map((c) => c.url)).toEqual([
      'https://us-central-1.telnyxcloudstorage.com/b/x?X-Amz-Signature=abc',
      `${BASE}/whatsapp/media/%2B12025550100/m4`,
    ]);

    const httpAnswers = [
      () => new Response(null, { status: 302, headers: { location: 'http://media.telnyx.com/y' } }),
      bytes,
    ];
    const toHttp = stubFetch(() => (httpAnswers.shift() ?? bytes)());
    const media = await provider(toHttp.fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://media.telnyx.com/x',
      mediaId: 'm2',
      maxBytes: 100,
    });
    expect(toHttp.calls.map((c) => c.url)).toEqual([
      'https://media.telnyx.com/x',
      `${BASE}/whatsapp/media/%2B12025550100/m2`,
    ]);
    expect(media.size).toBe(3);

    // A network failure is not the link's fault: no second try, the caller retries later.
    const down = stubFetch(() => {
      throw new TypeError('network down');
    });
    const error = await thrown(
      provider(down.fetchImpl).fetchWhatsAppMedia({
        businessNumber: OUR,
        url: 'https://media.telnyx.com/x',
        mediaId: 'm3',
        maxBytes: 100,
      }),
    );
    expect(error.code).toBe('network_error');
    expect(down.calls).toHaveLength(1);
  });

  it('tries the media id, with the key, when a link elsewhere refuses a request without it', async () => {
    const answers = [json(403, { errors: [{ code: '403' }] }), bytes];
    const { calls, fetchImpl } = stubFetch(() => (answers.shift() ?? bytes)());
    const media = await provider(fetchImpl).fetchWhatsAppMedia({
      businessNumber: OUR,
      url: 'https://media.example.test/x',
      mediaId: '1330663939258924',
      maxBytes: 100,
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://media.example.test/x',
      `${BASE}/whatsapp/media/%2B12025550100/1330663939258924`,
    ]);
    expect(calls[1]?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(media.size).toBe(3);

    // Without a media id there is nothing else to try.
    const alone = stubFetch(json(401, { errors: [{ code: '401' }] }));
    const error = await thrown(
      provider(alone.fetchImpl).fetchWhatsAppMedia({
        businessNumber: OUR,
        url: 'https://media.example.test/x',
        maxBytes: 100,
      }),
    );
    expect(error.status).toBe(401);
    expect(alone.calls).toHaveLength(1);
  });

  it('sends the key only to Telnyx hosts', () => {
    const base = 'https://api.telnyx.com/v2';
    for (const url of [
      'https://api.telnyx.com/v2/media/x',
      'https://media.telnyx.com/x',
      'https://us-central-1.telnyxcloudstorage.com/b/x',
    ]) {
      expect(sendsKeyTo(new URL(url), base), url).toBe(true);
    }
    for (const url of [
      'https://telnyx.com.evil.example/x',
      'https://eviltelnyx.com/x',
      'https://s3.amazonaws.com/bucket/x',
      'http://media.telnyx.com/x',
    ]) {
      expect(sendsKeyTo(new URL(url), base), url).toBe(false);
    }
    // A link that carries a login.
    const withLogin = new URL('https://media.telnyx.com/x');
    withLogin.username = 'someone';
    expect(sendsKeyTo(withLogin, base)).toBe(false);
    // A test or self-hosted API base counts as Telnyx's own host.
    expect(
      sendsKeyTo(new URL('https://telnyx.example.test/v2/x'), 'https://telnyx.example.test/v2'),
    ).toBe(true);
  });

  it('refuses a file larger than the limit', async () => {
    const { fetchImpl } = stubFetch(bytes);
    const error = await thrown(
      provider(fetchImpl).fetchWhatsAppMedia({ businessNumber: OUR, mediaId: 'm', maxBytes: 2 }),
    );
    expect(error.code).toBe('media_too_large');
  });

  it('maps a 404 (expired media id) to an error with the status', async () => {
    const { fetchImpl } = stubFetch(json(404, { errors: [{ code: '10005' }] }));
    const error = await thrown(
      provider(fetchImpl).fetchWhatsAppMedia({ businessNumber: OUR, mediaId: 'm', maxBytes: 9 }),
    );
    expect(error.status).toBe(404);
  });

  it('refuses a non-https URL without fetching it', async () => {
    const { calls, fetchImpl } = stubFetch(bytes);
    await thrown(
      provider(fetchImpl).fetchWhatsAppMedia({
        businessNumber: OUR,
        url: 'http://media.example.test/x',
        maxBytes: 9,
      }),
    );
    expect(calls).toHaveLength(0);
  });
});

describe('TelnyxMessagingProvider errors', () => {
  it('maps a 400 with code 40300 to opted_out', async () => {
    const { fetchImpl } = stubFetch(json(400, fixture('error-40300-stop')));
    const error = await thrown(provider(fetchImpl).sendSms({ ...sms, body: 'hi' }));
    expect(error.status).toBe(400);
    expect(error.code).toBe('40300');
    expect(error.failure.code).toBe('opted_out');
  });

  it('maps a 401 to provider_auth', async () => {
    const { fetchImpl } = stubFetch(json(401, fixture('error-401-auth')));
    const error = await thrown(provider(fetchImpl).sendWhatsApp({ ...sms, body: 'hi' }));
    expect(error.status).toBe(401);
    expect(error.code).toBe('10009');
    expect(error.failure).toEqual({
      code: 'provider_auth',
      message: 'Your phone provider rejected the saved API key.',
      retryable: false,
    });
  });

  it('never puts the phone number or the key from a 400 body in the message', async () => {
    const { fetchImpl } = stubFetch(json(400, fixture('error-400-invalid-to')));
    const error = await thrown(provider(fetchImpl).sendSms({ ...sms, body: 'hi' }));
    expect(error.name).toBe('TelnyxMessagingError');
    expect(error.message).toBe('Telnyx messaging error: status 400, code 40310');
    expect(error.message).not.toContain(CONTACT);
    expect(error.message).not.toContain('2025550123');
    expect(error.message).not.toContain(API_KEY);
    expect(JSON.stringify(error.failure)).not.toContain(CONTACT);
    expect(error.failure.code).toBe('invalid_number');
  });

  it('sanitizes an error code that is not a plain token', async () => {
    const { fetchImpl } = stubFetch(
      json(400, { errors: [{ code: `${CONTACT} ${API_KEY}`, title: 'x' }] }),
    );
    const error = await thrown(provider(fetchImpl).sendSms({ ...sms, body: 'hi' }));
    expect(error.code).toBe('unknown');
    expect(error.message).toBe('Telnyx messaging error: status 400, code unknown');
  });

  it('accepts a numeric Telnyx error code', async () => {
    const { fetchImpl } = stubFetch(json(400, { errors: [{ code: 40300, title: 'x' }] }));
    const error = await thrown(provider(fetchImpl).sendSms({ ...sms, body: 'hi' }));
    expect(error.code).toBe('40300');
    expect(error.failure.code).toBe('opted_out');
  });

  it('reads an unparseable error body as code unknown', async () => {
    const { fetchImpl } = stubFetch(
      () => new Response('<html>bad gateway</html>', { status: 502 }),
    );
    const error = await thrown(provider(fetchImpl).sendSms({ ...sms, body: 'hi' }));
    expect(error.status).toBe(502);
    expect(error.code).toBe('unknown');
    expect(error.failure).toMatchObject({ code: 'provider_error', retryable: true });
  });

  it('maps a network failure to a retryable provider_error', async () => {
    const { fetchImpl } = stubFetch(() => {
      throw new TypeError(`fetch failed for ${CONTACT}`);
    });
    const error = await thrown(provider(fetchImpl).sendSms({ ...sms, body: 'hi' }));
    expect(error.status).toBe(0);
    expect(error.code).toBe('network_error');
    expect(error.message).not.toContain(CONTACT);
    expect(error.failure).toMatchObject({ code: 'provider_error', retryable: true });
  });

  it('passes a time limit signal on both send requests', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return json(200, fixture('send-sms-response'))();
    }) as typeof fetch;
    await provider(fetchImpl).sendSms({ ...sms, body: 'hi' });
    await provider(fetchImpl).sendWhatsApp({ ...sms, body: 'hi' });
    expect(signals).toHaveLength(2);
    for (const signal of signals) {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(false);
    }
  });

  it.each(['sendSms', 'sendWhatsApp'] as const)(
    '%s gives up after the time limit with a status 0 timeout provider_error',
    async (method) => {
      const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })) as typeof fetch;
      const quick = new TelnyxMessagingProvider({
        apiKey: API_KEY,
        fetch: hanging,
        sendTimeoutMs: 20,
      });
      const error = await thrown(quick[method]({ ...sms, body: 'hi' }));
      expect(error).toMatchObject({ status: 0, code: 'timeout' });
      expect(error.failure.code).toBe('provider_error');
      expect(error.message).not.toContain(CONTACT);
    },
  );

  it('maps an invalid JSON success body to provider_error', async () => {
    const { fetchImpl } = stubFetch(() => new Response('{not json', { status: 200 }));
    const error = await thrown(provider(fetchImpl).sendSms({ ...sms, body: 'hi' }));
    expect(error.status).toBe(200);
    expect(error.code).toBe('invalid_response');
    expect(error.failure.code).toBe('provider_error');
  });

  it('maps a success body without data.id to provider_error', async () => {
    const { fetchImpl } = stubFetch(json(200, { data: { record_type: 'message' } }));
    const error = await thrown(provider(fetchImpl).sendWhatsApp({ ...sms, body: 'hi' }));
    expect(error.code).toBe('invalid_response');
    expect(error.failure.code).toBe('provider_error');
  });
});

describe('classifyTelnyxError', () => {
  it('maps 401 and 403 to provider_auth', () => {
    for (const status of [401, 403]) {
      expect(classifyTelnyxError(status, '10009')).toEqual({
        code: 'provider_auth',
        message: 'Your phone provider rejected the saved API key.',
        retryable: false,
      });
    }
  });

  it('maps 429 to a retryable provider_rate_limited', () => {
    expect(classifyTelnyxError(429, '10011')).toMatchObject({
      code: 'provider_rate_limited',
      retryable: true,
    });
  });

  it('maps 40300 (STOP) to opted_out, whatever the status', () => {
    for (const status of [400, 403, 422]) {
      expect(classifyTelnyxError(status, '40300')).toEqual({
        code: 'opted_out',
        message: 'The recipient has opted out of messages from this number.',
        retryable: false,
      });
    }
  });

  it('maps the invalid-destination codes to invalid_number', () => {
    for (const code of ['40001', '40012', '40310']) {
      expect(classifyTelnyxError(400, code)).toMatchObject({
        code: 'invalid_number',
        retryable: false,
      });
    }
  });

  it('maps any other 4xx to provider_rejected', () => {
    for (const [status, code] of [
      [400, '40302'],
      [404, 'unknown'],
      [422, '10015'],
    ] as const) {
      expect(classifyTelnyxError(status, code)).toMatchObject({
        code: 'provider_rejected',
        retryable: false,
      });
    }
  });

  it('maps 5xx and network errors (status 0) to a retryable provider_error', () => {
    for (const [status, code] of [
      [500, 'unknown'],
      [503, '10016'],
      [0, 'network_error'],
    ] as const) {
      expect(classifyTelnyxError(status, code)).toMatchObject({
        code: 'provider_error',
        retryable: true,
      });
    }
  });

  it('gives every failure a user-facing message', () => {
    for (const [status, code] of [
      [401, 'x'],
      [429, 'x'],
      [400, '40300'],
      [400, '40310'],
      [400, 'x'],
      [500, 'x'],
    ] as const) {
      expect(classifyTelnyxError(status, code).message.length).toBeGreaterThan(0);
    }
  });
});

describe('TelnyxMessagingProvider.ownsNumber', () => {
  const owned = fixture('list-phone-numbers-owned') as {
    data: Array<Record<string, unknown>>;
    meta: unknown;
  };
  const listing = (entries: Array<Record<string, unknown>>) =>
    json(200, { ...owned, data: entries });
  const listed = owned.data[0] as Record<string, unknown>;

  it('GETs /phone_numbers filtered by the digits, with the bearer key', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, owned));
    await provider(fetchImpl).ownsNumber(OUR);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.method).toBe('GET');
    const url = new URL(call?.url ?? '');
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/phone_numbers`);
    // Telnyx returns nothing for a filter with non-numerical characters, so no '+'.
    expect(url.searchParams.get('filter[phone_number]')).toBe('12025550100');
    expect(call?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(call?.body).toBeUndefined();
  });

  it('is true when the account lists exactly this number', async () => {
    const { fetchImpl } = stubFetch(json(200, owned));
    expect(await provider(fetchImpl).ownsNumber(OUR)).toBe(true);
  });

  it('is false for an empty listing', async () => {
    const { fetchImpl } = stubFetch(json(200, fixture('list-phone-numbers-empty')));
    expect(await provider(fetchImpl).ownsNumber(OUR)).toBe(false);
  });

  it('is false when only a longer number containing the digits is listed', async () => {
    const { fetchImpl } = stubFetch(listing([{ ...listed, phone_number: '+120255501001' }]));
    expect(await provider(fetchImpl).ownsNumber(OUR)).toBe(false);
  });

  // Allowlist (ruling AO): only a number the account currently controls may become a sender.
  it.each(['active', 'port-out-pending'])('is true for a %s number', async (status) => {
    const { fetchImpl } = stubFetch(listing([{ ...listed, status }]));
    expect(await provider(fetchImpl).ownsNumber(OUR)).toBe(true);
  });

  it.each([
    'port-pending',
    'port-failed',
    'purchase-pending',
    'purchase-failed',
    'deleted',
    'ported-out',
    'emergency-only',
    'requirement-info-pending',
    'requirement-info-under-review',
    'requirement-info-exception',
    'provision-pending',
    'something-new',
    '',
    'ACTIVE',
  ])('is false for a number whose status is %j', async (status) => {
    const { fetchImpl } = stubFetch(listing([{ ...listed, status }]));
    expect(await provider(fetchImpl).ownsNumber(OUR)).toBe(false);
  });

  it('is false for a listed number with no status', async () => {
    const { status: _omitted, ...withoutStatus } = listed;
    const { fetchImpl } = stubFetch(listing([withoutStatus]));
    expect(await provider(fetchImpl).ownsNumber(OUR)).toBe(false);
  });

  it('is true when one exact match is active among refused duplicates', async () => {
    const { fetchImpl } = stubFetch(
      listing([
        { ...listed, status: 'deleted' },
        { ...listed, status: 'active' },
      ]),
    );
    expect(await provider(fetchImpl).ownsNumber(OUR)).toBe(true);
  });

  it('bounds the request with an abort signal', async () => {
    let signal: AbortSignal | null | undefined;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      signal = init?.signal;
      return json(200, owned)();
    }) as typeof fetch;
    await provider(fetchImpl).ownsNumber(OUR);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
  });

  it('throws a status 0 timeout error when Telnyx does not answer in time', async () => {
    const slow = (async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    const error = await thrown(provider(slow).ownsNumber(OUR));
    expect(error).toMatchObject({ status: 0, code: 'timeout' });
  });

  it('gives up after the timeout when fetch waits on the signal', async () => {
    const hanging = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const quick = new TelnyxMessagingProvider({
      apiKey: API_KEY,
      fetch: hanging,
      ownershipTimeoutMs: 20,
    });
    const error = await thrown(quick.ownsNumber(OUR));
    expect(error).toMatchObject({ status: 0, code: 'timeout' });
  });

  it('throws a 401 TelnyxMessagingError carrying no key, number or body', async () => {
    const { fetchImpl } = stubFetch(json(401, fixture('error-401-auth')));
    const error = await thrown(provider(fetchImpl).ownsNumber(OUR));
    expect(error.status).toBe(401);
    expect(error.code).toBe('10009');
    expect(error.failure.code).toBe('provider_auth');
    for (const secret of [API_KEY, OUR, '12025550100', 'Authentication failed']) {
      expect(error.message).not.toContain(secret);
    }
  });

  it('throws on a server error, a network failure and an unreadable listing', async () => {
    const server = await thrown(provider(stubFetch(json(500, {})).fetchImpl).ownsNumber(OUR));
    expect(server.status).toBe(500);
    const offline = await thrown(
      provider((async () => {
        throw new TypeError('network down');
      }) as typeof fetch).ownsNumber(OUR),
    );
    expect(offline.status).toBe(0);
    const garbled = await thrown(
      provider(stubFetch(json(200, { data: 'nope' })).fetchImpl).ownsNumber(OUR),
    );
    expect(garbled).toMatchObject({ status: 200, code: 'invalid_response' });
  });

  it('refuses a number that is not E.164 without calling Telnyx', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, owned));
    expect(await provider(fetchImpl).ownsNumber('12')).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('TelnyxMessagingProvider.listWhatsAppTemplates', () => {
  const WABA = '895224350283834';
  /** A template row shaped like Telnyx's live answer (checked 2026-11-30). */
  const row = (over: Record<string, unknown> = {}) => ({
    id: '01a1eebd-fd65-7f3d-b392-02c9e02c97a0',
    record_type: 'whatsapp_message_template',
    template_id: '1143574491586906',
    name: 'order_ready',
    category: 'UTILITY',
    language: 'en_US',
    status: 'APPROVED',
    rejection_reason: 'NONE',
    quality_rating: 'UNKNOWN',
    parameter_format: 'POSITIONAL',
    components: [{ type: 'BODY', text: 'Your order {{1}} is ready.' }],
    whatsapp_business_account: { id: WABA },
    ...over,
  });

  it('filters by Meta WABA id, pages 250 at a time and keeps the account fields', async () => {
    const { calls, fetchImpl } = stubFetch(
      json(200, { data: [row()], meta: { page_number: 1, total_pages: 1 } }),
    );
    const listing = await provider(fetchImpl).listWhatsAppTemplates(WABA);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? '');
    expect(url.pathname).toBe('/v2/whatsapp/message_templates');
    expect(url.searchParams.get('filter[waba_id]')).toBe(WABA);
    expect(url.searchParams.get('page[size]')).toBe('250');
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(listing).toEqual({
      complete: true,
      templates: [
        {
          providerTemplateId: '01a1eebd-fd65-7f3d-b392-02c9e02c97a0',
          metaTemplateId: '1143574491586906',
          wabaId: WABA,
          name: 'order_ready',
          language: 'en_US',
          category: 'utility',
          status: 'APPROVED',
          rejectionReason: null,
          quality: 'UNKNOWN',
          parameterFormat: 'POSITIONAL',
          components: [{ type: 'BODY', text: 'Your order {{1}} is ready.' }],
        },
      ],
    });
  });

  it("drops another account's templates even when the filter is ignored", async () => {
    const { fetchImpl } = stubFetch(
      json(200, {
        data: [
          row(),
          row({ id: 'other', whatsapp_business_account: { id: '111' } }),
          row({ id: 'none', whatsapp_business_account: null }),
        ],
        meta: { page_number: 1, total_pages: 1 },
      }),
    );
    const listing = await provider(fetchImpl).listWhatsAppTemplates(WABA);
    expect(listing.templates.map((t) => t.providerTemplateId)).toEqual([
      '01a1eebd-fd65-7f3d-b392-02c9e02c97a0',
    ]);
    expect(listing.complete).toBe(true);
  });

  it('marks the listing incomplete when a row cannot be read', async () => {
    const { fetchImpl } = stubFetch(
      json(200, { data: [row(), { id: 'x' }], meta: { page_number: 1, total_pages: 1 } }),
    );
    const listing = await provider(fetchImpl).listWhatsAppTemplates(WABA);
    expect(listing.templates).toHaveLength(1);
    expect(listing.complete).toBe(false);
  });

  it('reads on while pages remain, and past a full page without a page count', async () => {
    const full = Array.from({ length: 250 }, (_, i) => row({ id: `t${i}` }));
    let page = 0;
    const { calls, fetchImpl } = stubFetch(() => {
      page += 1;
      const body =
        page === 1 ? { data: full } : { data: [row({ id: 'last' })], meta: { total_pages: 2 } };
      return json(200, body)();
    });
    const listing = await provider(fetchImpl).listWhatsAppTemplates(WABA);
    expect(calls.map((c) => new URL(c.url).searchParams.get('page[number]'))).toEqual(['1', '2']);
    expect(listing.templates).toHaveLength(251);
    expect(listing.complete).toBe(true);
  });

  it('throws status and code only on a refusal', async () => {
    const { fetchImpl } = stubFetch(json(401, { errors: [{ code: '10009', detail: 'secret' }] }));
    const error = await provider(fetchImpl)
      .listWhatsAppTemplates(WABA)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelnyxMessagingError);
    expect(error).toMatchObject({ status: 401, code: '10009' });
  });
});

describe('TelnyxMessagingProvider template writes', () => {
  const WABA = '895224350283834';
  const ID = '01a22b0a-676c-70a6-856c-dc5892feb34b';
  const answer = (over: Record<string, unknown> = {}) => ({
    data: {
      id: ID,
      record_type: 'whatsapp_message_template',
      template_id: '1234567890',
      name: 'order_ready',
      category: 'UTILITY',
      language: 'en',
      status: 'PENDING',
      rejection_reason: 'NONE',
      components: [{ type: 'BODY', text: 'Your order {{1}} is ready.' }],
      whatsapp_business_account: { id: WABA },
      ...over,
    },
  });
  const components = [
    {
      type: 'BODY',
      text: 'Your order {{1}} is ready.',
      example: { body_text: [['A-100']] },
    },
  ];

  it('creates a template on the account named in the body', async () => {
    const { calls, fetchImpl } = stubFetch(json(201, answer()));
    const record = await provider(fetchImpl).createWhatsAppTemplate({
      wabaId: WABA,
      name: 'order_ready',
      category: 'UTILITY',
      language: 'en',
      components,
    });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${BASE}/whatsapp/message_templates`);
    expect(calls[0]?.body).toEqual({
      waba_id: WABA,
      name: 'order_ready',
      category: 'UTILITY',
      language: 'en',
      components,
    });
    expect(record).toMatchObject({ providerTemplateId: ID, wabaId: WABA, status: 'PENDING' });
  });

  it('refuses an answer for another account', async () => {
    const { fetchImpl } = stubFetch(json(201, answer({ whatsapp_business_account: { id: '1' } })));
    const error = await provider(fetchImpl)
      .createWhatsAppTemplate({
        wabaId: WABA,
        name: 'order_ready',
        category: 'UTILITY',
        language: 'en',
        components,
      })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'account_mismatch' });
  });

  it("keeps WhatsApp's reason for a refusal, without links or the provider's name", async () => {
    const { fetchImpl } = stubFetch(
      json(400, {
        errors: [
          { code: '10015', detail: 'Invalid parameter. See https://example.com/docs for help' },
        ],
      }),
    );
    const error = await provider(fetchImpl)
      .createWhatsAppTemplate({
        wabaId: WABA,
        name: 'x',
        category: 'MARKETING',
        language: 'en',
        components,
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelnyxTemplateError);
    expect(error).toMatchObject({
      status: 400,
      code: '10015',
      detail: 'Invalid parameter. See  for help',
    });
    expect(templateRefusalDetail('Telnyx could not do it')).toBeNull();
    expect(templateRefusalDetail('a'.repeat(300))?.length).toBe(200);
  });

  it('edits only the components, by the template id', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, answer()));
    const record = await provider(fetchImpl).updateWhatsAppTemplate(ID, { components });
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.url).toBe(`${BASE}/whatsapp/message_templates/${ID}`);
    expect(calls[0]?.body).toEqual({ components });
    expect(record?.providerTemplateId).toBe(ID);
  });

  it('deletes by id, and says when the template is already gone', async () => {
    const gone = stubFetch(json(404, { errors: [{ code: '10005' }] }));
    expect(await provider(gone.fetchImpl).deleteWhatsAppTemplate(ID)).toBe('not_found');
    const ok = stubFetch(() => new Response(null, { status: 204 }));
    expect(await provider(ok.fetchImpl).deleteWhatsAppTemplate(ID)).toBe('deleted');
    expect(ok.calls[0]?.method).toBe('DELETE');
  });

  it('refuses an id that is not safe in a path, without calling', async () => {
    const { calls, fetchImpl } = stubFetch(json(200, answer()));
    await expect(provider(fetchImpl).deleteWhatsAppTemplate('../x')).rejects.toMatchObject({
      code: 'invalid_template_id',
    });
    expect(calls).toHaveLength(0);
  });

  it('throws status 0 when the provider does not answer', async () => {
    const fetchImpl = (async () => {
      throw new DOMException('slow', 'TimeoutError');
    }) as typeof fetch;
    await expect(
      provider(fetchImpl).updateWhatsAppTemplate(ID, { components }),
    ).rejects.toMatchObject({ status: 0, code: 'timeout' });
  });
});
