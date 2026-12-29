import { z } from 'zod';
import type {
  AuthorizedSmsRequest,
  AuthorizedWhatsAppReaction,
  AuthorizedWhatsAppRequest,
  FetchedMedia,
  MessagingProvider,
  OutboundMedia,
  ProviderMessage,
  WhatsAppTemplateRef,
} from '../types';
import {
  TelnyxMessagingError,
  TelnyxTemplateError,
  templateRefusalDetail,
} from './messaging-errors';
import {
  type WhatsAppTemplateListing,
  type WhatsAppTemplateRecord,
  whatsappTemplateRecordOf,
  whatsappTemplatesPageSchema,
} from './whatsapp-templates';

/** Templates are listed 250 a page (Telnyx's maximum), at most 20 pages (5,000, under Meta's 6,000). */
const TEMPLATE_PAGE_SIZE = 250;
const TEMPLATE_PAGE_LIMIT = 20;

const DEFAULT_API_BASE = 'https://api.telnyx.com/v2';

/**
 * Whether a file link may be sent the API key: the API's own host (`apiBase`), any other
 * `telnyx.com` host, or Telnyx's cloud storage. A webhook names the link, so a key sent anywhere
 * else would go to whoever that link points at.
 */
export function sendsKeyTo(url: URL, apiBase: string): boolean {
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  let apiHost = '';
  try {
    apiHost = new URL(apiBase).hostname.toLowerCase();
  } catch {
    // An unusable base matches nothing.
  }
  if (host === apiHost) return true;
  return ['telnyx.com', 'telnyxcloudstorage.com'].some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}
/** Telnyx accepts an `Idempotency-Key` of 1–255 letters, digits, hyphens or underscores. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,255}$/;
/** Both docs examples pin the template language with the `deterministic` policy. */
const TEMPLATE_LANGUAGE_POLICY = 'deterministic';

/** `POST /messages` and `POST /messages/whatsapp` both answer `{ data: { id, ... } }`. */
const sendResponseSchema = z.object({ data: z.object({ id: z.string().min(1).max(128) }) });
/** `GET /phone_numbers` answers `{ data: [{ phone_number, status, ... }], meta }`. */
const phoneNumbersSchema = z.object({
  data: z.array(z.object({ phone_number: z.string(), status: z.string().optional() })),
});
/**
 * The statuses of a number the account currently controls (ruling AO). An allowlist: a pending,
 * failed, deleted, ported-out, emergency-only or requirement-info number, an unknown status and a
 * missing status are all not owned. A number mid port-out is still the account's until it leaves.
 */
const OWNED_NUMBER_STATUSES: ReadonlySet<string> = new Set(['active', 'port-out-pending']);
/** How long the ownership check waits for Telnyx before giving up. */
const DEFAULT_OWNERSHIP_TIMEOUT_MS = 10_000;
/** How long a send waits for Telnyx before giving up. */
const DEFAULT_SEND_TIMEOUT_MS = 15_000;
/** How long an inbound media download may take, redirects and the file's bytes included. */
const DEFAULT_MEDIA_TIMEOUT_MS = 30_000;
/** Redirects an inbound media download follows by hand, each hop checked again (`sendsKeyTo`). */
const MAX_MEDIA_REDIRECTS = 3;
/**
 * A hosted media link that answers these is tried again by media id. 400 is there because a
 * presigned storage link refuses a request that also carries the key, and the first hop to a
 * Telnyx host carries it.
 */
const REFUSED: ReadonlySet<number> = new Set([400, 401, 403]);
/** Errors of a hosted media link itself, after which the media id is tried. */
const LINK_PROBLEMS: ReadonlySet<string> = new Set([
  'invalid_media_reference',
  'bad_redirect',
  'too_many_redirects',
]);
/** WhatsApp caps captions at 1024 bytes; longer text is cut on a character boundary. */
const MAX_CAPTION_BYTES = 1024;
/** Media kinds WhatsApp lets carry a caption. */
const CAPTIONED: ReadonlySet<OutboundMedia['kind']> = new Set(['image', 'video', 'document']);
const E164 = /^\+[1-9]\d{6,14}$/;
const errorBodySchema = z.object({
  errors: z.array(z.object({ code: z.union([z.string(), z.number()]) })).min(1),
});

export interface TelnyxMessagingProviderOptions {
  apiKey: string;
  fetch?: typeof fetch;
  apiBase?: string;
  /** The ownership check's time limit; tests shorten it. */
  ownershipTimeoutMs?: number;
  /** The send requests' time limit; tests shorten it. */
  sendTimeoutMs?: number;
  /** The media download's time limit; tests shorten it. */
  mediaTimeoutMs?: number;
}

/** Sends SMS and WhatsApp messages through Telnyx's v2 messaging API. */
export class TelnyxMessagingProvider implements MessagingProvider {
  readonly #apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly ownershipTimeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly mediaTimeoutMs: number;

  constructor(opts: TelnyxMessagingProviderOptions) {
    this.#apiKey = opts.apiKey;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.apiBase = opts.apiBase ?? DEFAULT_API_BASE;
    this.ownershipTimeoutMs = opts.ownershipTimeoutMs ?? DEFAULT_OWNERSHIP_TIMEOUT_MS;
    this.sendTimeoutMs = opts.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.mediaTimeoutMs = opts.mediaTimeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
  }

  async sendSms(input: AuthorizedSmsRequest): Promise<ProviderMessage> {
    return this.send('/messages', input.idempotencyKey, {
      from: input.from,
      to: input.to,
      text: input.body,
    });
  }

  /**
   * A template wins over everything: a template send never falls back to free text. Otherwise one
   * file (with `body` as its caption where WhatsApp allows one) or the text. `replyTo` quotes a
   * message by its wamid (`context.message_id`, Telnyx's "Reply Context" guide).
   */
  async sendWhatsApp(input: AuthorizedWhatsAppRequest): Promise<ProviderMessage> {
    const content: Record<string, unknown> | null =
      input.template !== undefined
        ? templateMessage(input.template)
        : input.media !== undefined
          ? mediaMessage(input.media, input.body)
          : input.body !== undefined
            ? { type: 'text', text: { body: input.body } }
            : null;
    if (content === null) throw new Error('WhatsApp send needs a body, a file or a template');
    const whatsappMessage =
      input.replyTo !== undefined && input.template === undefined
        ? { ...content, context: { message_id: input.replyTo } }
        : content;
    return this.send('/messages/whatsapp', input.idempotencyKey, {
      from: input.from,
      to: input.to,
      whatsapp_message: whatsappMessage,
    });
  }

  /** `{ type: 'reaction', reaction: { message_id, emoji } }`; an empty emoji removes it (Meta's rule). */
  async sendWhatsAppReaction(input: AuthorizedWhatsAppReaction): Promise<ProviderMessage> {
    return this.send('/messages/whatsapp', input.idempotencyKey, {
      from: input.from,
      to: input.to,
      whatsapp_message: {
        type: 'reaction',
        reaction: { message_id: input.targetChannelMessageId, emoji: input.emoji },
      },
    });
  }

  /**
   * Downloads an inbound WhatsApp file: the Telnyx-hosted `url` when the webhook carried one,
   * otherwise `GET /whatsapp/media/{business_number}/{media_id}`, which answers the raw bytes with
   * their MIME type. The key goes only to a Telnyx host (`sendsKeyTo`), checked again at each
   * redirect: a link elsewhere is downloaded without it, as Telnyx's guide downloads a hosted
   * link. A link that refuses the request (400, 401, 403) or cannot be followed (not https, a bad or
   * endless redirect) is tried again by media id, when the webhook carried one. Throws a TelnyxMessagingError (status and code only) on a
   * non-200, a timeout, or a file over `maxBytes`.
   */
  async fetchWhatsAppMedia(input: {
    businessNumber: string;
    url?: string;
    mediaId?: string;
    maxBytes: number;
  }): Promise<FetchedMedia> {
    const byId =
      input.mediaId !== undefined && E164.test(input.businessNumber)
        ? `${this.apiBase}/whatsapp/media/${encodeURIComponent(input.businessNumber)}/${encodeURIComponent(input.mediaId)}`
        : null;
    let res: Response;
    if (input.url === undefined) {
      if (byId === null) throw new TelnyxMessagingError(0, 'invalid_media_reference');
      res = await this.#fetchMedia(byId);
    } else {
      let fromLink: Response | null = null;
      try {
        fromLink = await this.#fetchMedia(input.url);
      } catch (error) {
        const linkProblem = error instanceof TelnyxMessagingError && LINK_PROBLEMS.has(error.code);
        if (!linkProblem || byId === null) throw error;
      }
      if (fromLink !== null && (byId === null || !REFUSED.has(fromLink.status))) {
        res = fromLink;
      } else {
        await fromLink?.body?.cancel().catch(() => undefined);
        res = await this.#fetchMedia(byId as string);
      }
    }
    if (res.status !== 200 || res.body === null) {
      throw new TelnyxMessagingError(
        res.status,
        res.status === 200 ? 'empty_body' : await errorCode(res),
      );
    }
    const length = Number(res.headers.get('content-length'));
    const size = Number.isFinite(length) && length > 0 ? length : null;
    if (size !== null && size > input.maxBytes) {
      await res.body.cancel();
      throw new TelnyxMessagingError(413, 'media_too_large');
    }
    const contentType =
      res.headers.get('content-type')?.slice(0, 128) || 'application/octet-stream';
    return { body: res.body, contentType, size };
  }

  /**
   * One media request, redirects followed by hand (at most MAX_MEDIA_REDIRECTS), each hop https.
   * The key goes with a hop only while every hop so far was one `sendsKeyTo` allows and on the
   * first hop's origin: a redirect can take it away, never add it, so a link elsewhere cannot
   * steer a request with the key to a Telnyx address of its choosing. Leaving the origin drops it,
   * as fetch does when it follows a redirect itself (a presigned storage link refuses a request
   * that also carries a key).
   */
  async #fetchMedia(target: string): Promise<Response> {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      throw new TelnyxMessagingError(0, 'invalid_media_reference');
    }
    const signal = AbortSignal.timeout(this.mediaTimeoutMs);
    const origin = url.origin;
    let withKey = true;
    for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
      if (url.protocol !== 'https:') throw new TelnyxMessagingError(0, 'invalid_media_reference');
      withKey = withKey && url.origin === origin && sendsKeyTo(url, this.apiBase);
      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: withKey ? { authorization: `Bearer ${this.#apiKey}` } : {},
          signal,
        });
      } catch (error) {
        const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
        throw new TelnyxMessagingError(0, timedOut ? 'timeout' : 'network_error');
      }
      if (res.status < 300 || res.status >= 400) return res;
      const location = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      try {
        if (location === null) throw new Error('no location');
        url = new URL(location, url);
      } catch {
        throw new TelnyxMessagingError(0, 'bad_redirect');
      }
    }
    throw new TelnyxMessagingError(0, 'too_many_redirects');
  }

  /**
   * Whether `e164` is a number in this API key's Telnyx account. Telnyx returns nothing for a
   * filter with non-numerical characters, so the digits are sent and every listed `phone_number`
   * is compared to the number exactly (the filter may match more than one). Only an `active` or
   * `port-out-pending` number counts (ruling AO). Throws a TelnyxMessagingError (status and code
   * only) on any non-200; a request Telnyx does not answer within the time limit throws status 0,
   * code `timeout`.
   */
  async ownsNumber(e164: string): Promise<boolean> {
    if (!E164.test(e164)) return false;
    const query = new URLSearchParams({ 'filter[phone_number]': e164.slice(1) });
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBase}/phone_numbers?${query}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.#apiKey}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.ownershipTimeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      throw new TelnyxMessagingError(0, timedOut ? 'timeout' : 'network_error');
    }
    if (res.status !== 200) throw new TelnyxMessagingError(res.status, await errorCode(res));
    let parsed: z.infer<typeof phoneNumbersSchema>;
    try {
      parsed = phoneNumbersSchema.parse(await res.json());
    } catch {
      throw new TelnyxMessagingError(res.status, 'invalid_response');
    }
    return parsed.data.some(
      (n) =>
        n.phone_number === e164 && n.status !== undefined && OWNED_NUMBER_STATUSES.has(n.status),
    );
  }

  /**
   * Every WhatsApp template of one business account (`GET /whatsapp/message_templates` with
   * `filter[waba_id]`, Meta's WABA id), 250 a page, at most 20 pages. Rows of any other account are
   * dropped here, whatever the filter did: the account is shared between workspaces on a platform
   * key. `complete` is false when a row could not be read or the pages ran out, so the caller never
   * takes a missing template as deleted. Throws a TelnyxMessagingError (status and code only) on
   * any non-200 or an unreadable page; status 0 when Telnyx did not answer in time.
   */
  async listWhatsAppTemplates(wabaId: string): Promise<WhatsAppTemplateListing> {
    const templates: WhatsAppTemplateRecord[] = [];
    let complete = true;
    for (let page = 1; page <= TEMPLATE_PAGE_LIMIT; page += 1) {
      const query = new URLSearchParams({
        'filter[waba_id]': wabaId,
        'page[number]': String(page),
        'page[size]': String(TEMPLATE_PAGE_SIZE),
      });
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.apiBase}/whatsapp/message_templates?${query}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${this.#apiKey}`, accept: 'application/json' },
          signal: AbortSignal.timeout(this.ownershipTimeoutMs),
        });
      } catch (error) {
        const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
        throw new TelnyxMessagingError(0, timedOut ? 'timeout' : 'network_error');
      }
      if (res.status !== 200) throw new TelnyxMessagingError(res.status, await errorCode(res));
      let parsed: z.infer<typeof whatsappTemplatesPageSchema>;
      try {
        parsed = whatsappTemplatesPageSchema.parse(await res.json());
      } catch {
        throw new TelnyxMessagingError(res.status, 'invalid_response');
      }
      for (const row of parsed.data) {
        const record = whatsappTemplateRecordOf(row);
        if (record === null) complete = false;
        else if (record.wabaId === wabaId) templates.push(record);
      }
      const pages = parsed.meta?.total_pages;
      const more = pages === undefined ? parsed.data.length >= TEMPLATE_PAGE_SIZE : page < pages;
      if (!more) return { templates, complete };
    }
    return { templates, complete: false };
  }

  /**
   * Submits a new WhatsApp template to Meta for review (`POST /whatsapp/message_templates`, the
   * WABA in the body). Answers the template as the provider holds it, PENDING. A refusal throws a
   * TelnyxTemplateError with WhatsApp's reason when it gave one; a request the provider did not
   * answer in time throws status 0, code `timeout`, and may still have been submitted.
   */
  async createWhatsAppTemplate(input: {
    wabaId: string;
    name: string;
    category: 'MARKETING' | 'UTILITY';
    language: string;
    components: readonly Record<string, unknown>[];
  }): Promise<WhatsAppTemplateRecord> {
    const record = await this.templateWrite('POST', '/whatsapp/message_templates', {
      waba_id: input.wabaId,
      name: input.name,
      category: input.category,
      language: input.language,
      components: input.components,
    });
    if (record === null) throw new TelnyxTemplateError(201, 'invalid_response');
    // A template answered for another account is never stored as this one's.
    if (record.wabaId !== null && record.wabaId !== input.wabaId) {
      throw new TelnyxTemplateError(201, 'account_mismatch');
    }
    return { ...record, wabaId: input.wabaId };
  }

  /**
   * Changes an approved or rejected template's components (`PATCH /whatsapp/message_templates/{id}`;
   * the category, name and language never change). Meta reviews it again. Answers the template, or
   * null when the answer could not be read (the change was still made).
   */
  async updateWhatsAppTemplate(
    templateId: string,
    input: { components: readonly Record<string, unknown>[] },
  ): Promise<WhatsAppTemplateRecord | null> {
    return this.templateWrite(
      'PATCH',
      `/whatsapp/message_templates/${templateIdPath(templateId)}`,
      {
        components: input.components,
      },
    );
  }

  /**
   * Deletes a template at Meta (`DELETE /whatsapp/message_templates/{id}`). `not_found` when the
   * provider no longer has it. Meta keeps the name blocked for 30 days.
   */
  async deleteWhatsAppTemplate(templateId: string): Promise<'deleted' | 'not_found'> {
    const res = await this.templateFetch(
      'DELETE',
      `/whatsapp/message_templates/${templateIdPath(templateId)}`,
    );
    if (res.status === 404) return 'not_found';
    if (!res.ok) throw await templateError(res);
    return 'deleted';
  }

  private async templateFetch(
    method: 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.apiBase}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.#apiKey}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.sendTimeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      throw new TelnyxTemplateError(0, timedOut ? 'timeout' : 'network_error');
    }
  }

  private async templateWrite(
    method: 'POST' | 'PATCH',
    path: string,
    body: Record<string, unknown>,
  ): Promise<WhatsAppTemplateRecord | null> {
    const res = await this.templateFetch(method, path, body);
    if (!res.ok) throw await templateError(res);
    try {
      const parsed = templateAnswerSchema.safeParse(await res.json());
      return parsed.success ? whatsappTemplateRecordOf(parsed.data.data) : null;
    } catch {
      return null;
    }
  }

  private async send(
    path: string,
    idempotencyKey: string,
    body: Record<string, unknown>,
  ): Promise<ProviderMessage> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#apiKey}`,
      'content-type': 'application/json',
    };
    if (IDEMPOTENCY_KEY.test(idempotencyKey)) headers['idempotency-key'] = idempotencyKey;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBase}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.sendTimeoutMs),
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        // Telnyx may have accepted the message before the limit, so a blind retry could send twice.
        throw new TelnyxMessagingError(0, 'timeout', {
          code: 'provider_error',
          message:
            'Your phone provider did not answer in time. The message may still have been sent.',
          retryable: false,
        });
      }
      throw new TelnyxMessagingError(0, 'network_error');
    }
    if (!res.ok) throw new TelnyxMessagingError(res.status, await errorCode(res));

    let parsed: z.infer<typeof sendResponseSchema>;
    try {
      parsed = sendResponseSchema.parse(await res.json());
    } catch {
      // Telnyx may have accepted the message, so a blind retry could send it twice.
      throw new TelnyxMessagingError(res.status, 'invalid_response', {
        code: 'provider_error',
        message: 'Your phone provider sent an unreadable response.',
        retryable: false,
      });
    }
    return { providerMessageId: parsed.data.id, state: 'queued' };
  }
}

/** Cuts UTF-8 text to `max` bytes without splitting a character. */
function capBytes(text: string, max: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= max) return text;
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = encoder.encode(char).length;
    if (used + size > max) break;
    out += char;
    used += size;
  }
  return out;
}

/**
 * One file (Telnyx's `WhatsappMedia`: `link`, `caption`, `filename`, `voice`). A voice note is sent
 * as `audio` with `voice: true` (OGG/Opus, Meta's rule); captions only on images, videos and
 * documents.
 */
function mediaMessage(media: OutboundMedia, body: string | undefined): Record<string, unknown> {
  const type = media.kind === 'voice' ? 'audio' : media.kind;
  const caption =
    body?.trim() && CAPTIONED.has(media.kind)
      ? capBytes(body.trim(), MAX_CAPTION_BYTES)
      : undefined;
  return {
    type,
    [type]: {
      link: media.link,
      ...(caption ? { caption } : {}),
      ...(media.kind === 'document' && media.fileName ? { filename: media.fileName } : {}),
      ...(media.kind === 'voice' ? { voice: true } : {}),
    },
  };
}

const textParameters = (values: readonly string[]) =>
  values.map((text) => ({ type: 'text', text }));

/**
 * Telnyx's template components (Meta's shape): the header and body parameters in order, then one
 * `button` component per URL button with its `index` (an integer) and the end of the link.
 * Components with nothing to fill are left out.
 */
function templateMessage(template: WhatsAppTemplateRef) {
  const components: Record<string, unknown>[] = [];
  if (template.headerParameters && template.headerParameters.length > 0) {
    components.push({ type: 'header', parameters: textParameters(template.headerParameters) });
  }
  if (template.parameters.length > 0) {
    components.push({ type: 'body', parameters: textParameters(template.parameters) });
  }
  for (const button of template.buttons ?? []) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: button.index,
      parameters: textParameters(button.parameters),
    });
  }
  return {
    type: 'template',
    template: {
      name: template.name,
      language: { policy: TEMPLATE_LANGUAGE_POLICY, code: template.language },
      ...(components.length === 0 ? {} : { components }),
    },
  };
}

/** The first `errors[].code`, or `unknown`. The body itself is never kept. */
async function errorCode(res: Response): Promise<string> {
  try {
    const parsed = errorBodySchema.safeParse(await res.json());
    return parsed.success ? String(parsed.data.errors[0]?.code ?? 'unknown') : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** A template write answers `{ data: { ...template } }`. */
const templateAnswerSchema = z.object({ data: z.unknown() });
const templateErrorSchema = z.object({
  errors: z
    .array(
      z.object({
        code: z.union([z.string(), z.number()]).optional(),
        title: z.string().optional(),
        detail: z.string().optional(),
      }),
    )
    .min(1),
});
const TEMPLATE_ID = /^[A-Za-z0-9-]{1,128}$/;

/** A provider template id, safe in a path. */
function templateIdPath(templateId: string): string {
  if (!TEMPLATE_ID.test(templateId)) throw new TelnyxTemplateError(400, 'invalid_template_id');
  return templateId;
}

/** A refused template write, with WhatsApp's reason when it gave a usable one. */
async function templateError(res: Response): Promise<TelnyxTemplateError> {
  try {
    const parsed = templateErrorSchema.safeParse(await res.json());
    if (!parsed.success) return new TelnyxTemplateError(res.status, 'unknown');
    const first = parsed.data.errors[0];
    return new TelnyxTemplateError(
      res.status,
      String(first?.code ?? 'unknown'),
      templateRefusalDetail(first?.detail ?? first?.title),
    );
  } catch {
    return new TelnyxTemplateError(res.status, 'unknown');
  }
}
