import {
  type AttachmentKind,
  type ComposerReason,
  type ComposerState,
  type MessagingChannel,
  newId,
  placeholderValues,
  registrationHold,
  renderTemplate,
  templatePlaceholders,
} from '@knoqra/core';
import {
  contact,
  conversation,
  createDb,
  type Database,
  type Message,
  message,
  messageAttachment,
  messageTemplate,
  type Tx,
  withTenant,
} from '@knoqra/db';
import {
  type MessagingProvider,
  type OutboundMedia,
  TelnyxMessagingError,
  type WhatsAppTemplateRef,
} from '@knoqra/providers';
import { and, desc, eq, gt, isNull, like, sql } from 'drizzle-orm';
import { connectionString, type Env } from '../env';
import { isUniqueViolation } from '../lib/contact-fields';
import type { Tenant } from '../lib/context';
import type { ErrorCode } from '../lib/envelope';
import { includedUsageOf } from '../lib/included-usage';
import { logger } from '../lib/logger';
import {
  MESSAGE_PRICE_CATEGORIES,
  type MessagePriceCategory,
  messagePriceMicros,
  messageRefused,
} from '../lib/message-pricing';
import { publish } from '../lib/realtime';
import { retryOnConflict } from '../lib/retry';
import { loadMessageExtras } from './attachments';
import { type AuditActor, insertMessagingAudit } from './audit';
import { composerFor, smsRegistrationUsOnly } from './composer';
import { ledgerMessageCost, type MessageCostHook, type MessageCostRefusal } from './cost';
import { isReplyable, type MessageJson, messageJson } from './json';
import { PROVIDER_LINK_SECONDS, publicOrigin, signedMediaUrl } from './media-url';
import { hasTelnyxCredential, messagingProviderFor, type Sender, senderFor } from './senders';
import {
  type ConversationRow,
  insertMessage,
  type ProviderSendResult,
  recordProviderResult,
} from './store';
import {
  fillBlanks,
  hasNamedFields,
  renderMixedBody,
  type TemplateParts,
  templateBlanks,
  templateParts,
  VALUES_MISMATCH,
} from './template-fields';

export const CONVERSATION_ID_PATTERN = /^cv_[0-9a-f]{32}$/;
const TEMPLATE_ID_PATTERN = /^mt_[0-9a-f]{32}$/;
const CLIENT_MESSAGE_ID_UNIQUE = 'message_organization_id_client_message_id_unique';

export interface SendDeps {
  db: Database;
  env: Env;
  /** The person sending; `userId` null only for an automatic keyword reply (`sendKeywordReply`). */
  tenant: Tenant | AuditActor;
  /** Defaults to the ledger: reserve the channel's rate on M2's wallet. Tests inject stubs. */
  cost?: MessageCostHook;
  /** Defaults to `messagingProviderFor(tx, sender, env)`; tests inject stubs. Null means none. */
  provider?: MessagingProvider | null;
  /** The fetch the Telnyx provider uses; tests inject fixtures (no network in tests). */
  fetch?: typeof fetch;
  /**
   * Runs the provider send after the response (the request's `waitUntil`), so the route answers as
   * soon as the message is stored. Absent, the send happens before `sendMessage` returns.
   */
  background?: (task: Promise<unknown>) => void;
  /** The request's URL: the origin the provider fetches an outbound file from, when unset. */
  requestUrl?: string;
}

/**
 * A free-text message (`body`), a file (`attachmentId`, with `body` as its caption), or a template
 * (`templateId`, alone). The route answers 400 otherwise; here it throws.
 */
export interface SendInput {
  clientMessageId: string;
  body?: string;
  templateId?: string;
  /**
   * The values for a WhatsApp template's numbered, header or URL button blanks, by field key
   * (`body.1`, `header.1`, `button.0`; the template list's `sendFields`). Template sends only.
   */
  templateFields?: Record<string, string>;
  /**
   * Template sends only: the price the person was shown. A send whose own price differs is refused
   * (409 `price_changed`) before anything is held; without it the send is held at its own price.
   */
  expectedPriceMicros?: number;
  /** A draft attachment uploaded to this conversation (WhatsApp only). */
  attachmentId?: string;
  /** A message of this conversation to quote (inbound WhatsApp with its channel id). */
  replyToMessageId?: string;
}

/**
 * The provider request of a queued message, stored on it (`dispatch_payload`) so that whoever claims
 * it can send it, now or after a crash. Ids, never credentials.
 */
export interface DispatchPayload {
  channel: MessagingChannel;
  from: string;
  to: string;
  body?: string;
  templateId?: string;
  template?: WhatsAppTemplateRef;
  media?: { attachmentId: string; kind: Exclude<AttachmentKind, 'sticker'>; fileName?: string };
  replyTo?: string;
  /** Where the provider fetches the file from (an https origin). */
  origin?: string;
}

export type SendError = {
  kind: 'error';
  status: 402 | 404 | 409 | 422;
  code: ErrorCode;
  message: string;
};
export type SendResult = { kind: 'created' | 'replayed'; message: MessageJson } | SendError;

const BLOCKED_COPY: Partial<Record<ComposerReason, string>> = {
  consent_required: 'no consent is on file for this channel.',
  revoked: 'consent was withdrawn.',
  opted_out: 'they opted out.',
  do_not_contact: 'they are marked do not contact.',
};
const PAUSED_COPY: Partial<Record<ComposerReason, string>> = {
  no_sender: 'this channel has no sender yet.',
  registration_pending: 'sender registration is still pending.',
  registration_rejected: 'sender registration was rejected.',
  live_disabled: 'live sending is not switched on here.',
};
/** M2's call copy, for a message. */
const SPEND_COPY: Record<MessageCostRefusal, string> = {
  insufficient_funds: 'Not enough credit for this message.',
  stop_cap: 'This message would pass the monthly spend cap.',
};

interface Refusal {
  kind: 'refused';
  outcome: 'denied' | 'not_found';
  reason: string;
  error: SendError;
  metadata?: Record<string, unknown>;
}

interface Ready {
  kind: 'ready';
  messageId: string;
  conversationId: string;
  provider: MessagingProvider;
  /** The stored message, as JSON, before the provider is called. */
  queued: MessageJson;
}

type Prepared = Ready | Refusal | { kind: 'replayed'; message: MessageJson };

const refuse = (
  outcome: Refusal['outcome'],
  reason: string,
  status: SendError['status'],
  code: ErrorCode,
  text: string,
  metadata?: Record<string, unknown>,
): Refusal => ({
  kind: 'refused',
  outcome,
  reason,
  error: { kind: 'error', status, code, message: text },
  ...(metadata ? { metadata } : {}),
});

/** The price shown before sending is no longer the price: check it again. */
export const PRICE_CHANGED_MESSAGE = 'The price changed. Check the new price.';

/** Why nothing can be sent to a short code or sender ID. */
export const NOT_TEXTABLE_MESSAGE =
  "KNOQRA can't text short codes or sender IDs. Messages from this sender still arrive here.";

/** Why nothing can be sent to a number the edition sells no message to (`messageRefused`). */
export function destinationRefusedMessage(channel: MessagingChannel): string {
  return channel === 'sms'
    ? "KNOQRA can't text numbers in this country."
    : "KNOQRA can't message numbers in this country on this channel.";
}

const conversationNotFound = (reason: string) =>
  refuse('not_found', reason, 404, 'not_found', 'Conversation not found.');

/** Composer gating; null when a send of this kind may proceed. */
function gate(state: ComposerState, wantsTemplate: boolean): Refusal | null {
  if (state.reason === 'sender_id') {
    return refuse('denied', state.reason, 422, 'not_textable', NOT_TEXTABLE_MESSAGE);
  }
  if (state.mode === 'blocked') {
    const copy = BLOCKED_COPY[state.reason] ?? 'sending is not allowed.';
    return refuse(
      'denied',
      state.reason,
      422,
      'send_blocked',
      `Messages to this contact are blocked: ${copy}`,
    );
  }
  if (state.mode === 'paused') {
    const copy = PAUSED_COPY[state.reason] ?? 'sending is not available.';
    return refuse('denied', state.reason, 422, 'send_paused', `Sending is paused: ${copy}`);
  }
  if (state.mode === 'template_only' && !wantsTemplate) {
    return refuse(
      'denied',
      state.reason,
      422,
      'template_required',
      'The 24-hour WhatsApp window is closed. Send an approved template instead.',
    );
  }
  return null;
}

const templateRefusal = (reason: string, text: string, metadata?: Record<string, unknown>) =>
  refuse('denied', reason, 422, 'validation_error', text, metadata);

/** A named field (`{{company}}`) the contact has no value for. */
const missingValuesRefusal = (missing: string[], metadata: Record<string, unknown>) =>
  templateRefusal(
    'template_missing_values',
    `This template needs ${missing.map((n) => `{{${n}}}`).join(' and ')}, which this contact doesn't have.`,
    { ...metadata, missing },
  );

export const META_FIELDS_REQUIRED =
  'Live WhatsApp templates need the Meta template name and language.';

/** Why a template Meta holds back can't be sent, by its status. */
const HELD_COPY: Partial<Record<string, string>> = {
  paused:
    'Meta paused this template because people reported or blocked it. It usually comes back within a few hours.',
  disabled: 'Meta turned this template off, so it can no longer be sent.',
};

export { needsSendFields } from './template-fields';

interface ResolvedTemplate {
  body: string;
  whatsappTemplate: WhatsAppTemplateRef | null;
  /** A WhatsApp template's header, footer and buttons as the recipient gets them, or null. */
  parts: TemplateParts | null;
  /** What the message is charged as: the category Meta gives a WhatsApp template, else null. */
  priceCategory: MessagePriceCategory | null;
}

/** The category a WhatsApp template is charged as, from the one Meta gave it (null: not read yet). */
function templatePriceCategory(
  channel: MessagingChannel,
  category: string | null,
): MessagePriceCategory | null {
  if (channel !== 'whatsapp') return null;
  const found = MESSAGE_PRICE_CATEGORIES.find((known) => known === category?.toLowerCase());
  return found && found !== 'service' ? found : null;
}

/**
 * Meta's body parameters: the rendered value of each placeholder, once each, in order of first
 * appearance. The Meta template must declare its variables in that same order.
 */
function templateParameters(
  body: string,
  recipient: { displayName: string; company: string | null },
): string[] {
  const names = templatePlaceholders(body);
  if (!names.ok) throw new Error('rendered template has unknown placeholders');
  return names.value.map((name) => {
    const value = renderTemplate(`{{${name}}}`, recipient);
    if (!value.ok) throw new Error('rendered template has a missing value');
    return value.value;
  });
}

/**
 * The contact's fields for template placeholders. A contact created by an inbound message is named
 * after its own number, which is not a name: `{{first_name}}` and `{{name}}` count as missing then,
 * rather than greeting "Hi +1202...".
 */
function placeholderFields(recipient: {
  phone: string;
  displayName: string;
  company: string | null;
}) {
  const named = recipient.displayName.trim() !== recipient.phone;
  return { displayName: named ? recipient.displayName : '', company: recipient.company };
}

/** The template's rendered body, or why it cannot be sent on this conversation. */
async function resolveTemplate(
  tx: Tx,
  templateId: string,
  channel: MessagingChannel,
  recipient: { displayName: string; company: string | null },
  viaTelnyx: boolean,
  values: Readonly<Record<string, string>> | undefined,
): Promise<ResolvedTemplate | Refusal> {
  const notFound = refuse(
    'not_found',
    'template_not_found',
    404,
    'not_found',
    'Template not found.',
    {
      templateId: TEMPLATE_ID_PATTERN.test(templateId) ? templateId : null,
    },
  );
  if (!TEMPLATE_ID_PATTERN.test(templateId)) return notFound;
  const [tpl] = await tx
    .select()
    .from(messageTemplate)
    .where(eq(messageTemplate.id, templateId))
    .limit(1);
  if (!tpl) return notFound;
  const meta = { templateId };
  if (tpl.archivedAt) {
    return templateRefusal('template_archived', 'This template is archived.', meta);
  }
  if (tpl.channel !== channel) {
    return templateRefusal(
      'template_channel_mismatch',
      'This template is for another channel.',
      meta,
    );
  }
  // SMS templates need no outside approval; WhatsApp templates must be approved by Meta.
  if (channel === 'whatsapp' && tpl.approvalStatus !== 'approved') {
    const held = HELD_COPY[tpl.approvalStatus];
    if (held) return templateRefusal(`template_${tpl.approvalStatus}`, held, meta);
    return templateRefusal('template_not_approved', 'This template is not approved yet.', meta);
  }
  // Telnyx sends a WhatsApp template by its Meta name and language, never as free text.
  const live = channel === 'whatsapp' && viaTelnyx;
  if (live && (!tpl.whatsappTemplateName || !tpl.whatsappLanguage)) {
    return templateRefusal('template_meta_missing', META_FIELDS_REQUIRED, meta);
  }
  const blanks =
    channel === 'whatsapp'
      ? templateBlanks(tpl.body, tpl.whatsappComponents)
      : { fields: [], supported: true };
  // A blank KNOQRA can't fill in (a media header, a copy-code button): refuse it rather than send
  // it wrong.
  if (live && !blanks.supported) {
    return templateRefusal(
      'template_needs_fields',
      "This template has blanks KNOQRA can't fill in yet. Use another template for now.",
      meta,
    );
  }
  // Meta's numbered blanks, a header blank or a URL button blank: the person sending typed the
  // values, which are checked and filled in here.
  if (blanks.supported && blanks.fields.length > 0) {
    const filled = fillBlanks(tpl.body, blanks, values);
    if (!filled.ok) {
      const { reason, message, field } = filled.error;
      return templateRefusal(reason, message, { ...meta, ...(field ? { field } : {}) });
    }
    // No numbered blanks in the body: a KNOQRA template linked to a Meta template keeps its named
    // fields there, which still come from the contact. Both kinds in one body (the template
    // builder's): the contact fields take the Meta numbers the typed blanks leave.
    let body = filled.value.body;
    let parameters = filled.value.bodyParameters;
    if (parameters.length === 0) {
      const rendered = renderTemplate(tpl.body, recipient);
      if (!rendered.ok) return missingValuesRefusal(rendered.error.missing, meta);
      body = rendered.value;
      parameters = templateParameters(tpl.body, recipient);
    } else if (hasNamedFields(tpl.body)) {
      const mixed = renderMixedBody(
        tpl.body,
        filled.value.bodyValues,
        placeholderValues(recipient),
      );
      if (!mixed.ok) return missingValuesRefusal(mixed.missing, meta);
      body = mixed.body;
      parameters = mixed.parameters;
    }
    const whatsappTemplate =
      live && tpl.whatsappTemplateName && tpl.whatsappLanguage
        ? {
            name: tpl.whatsappTemplateName,
            language: tpl.whatsappLanguage,
            parameters,
            ...(filled.value.headerParameters.length > 0
              ? { headerParameters: filled.value.headerParameters }
              : {}),
            ...(filled.value.buttons.length > 0 ? { buttons: filled.value.buttons } : {}),
          }
        : null;
    const parts =
      channel === 'whatsapp' ? templateParts(tpl.whatsappComponents, filled.value) : null;
    return {
      body,
      whatsappTemplate,
      parts,
      priceCategory: templatePriceCategory(channel, tpl.whatsappCategory),
    };
  }
  // Values for a template with no blanks to fill: it changed since it was picked.
  if (values !== undefined && Object.keys(values).length > 0) {
    return templateRefusal('template_values_mismatch', VALUES_MISMATCH, meta);
  }
  const rendered = renderTemplate(tpl.body, recipient);
  if (!rendered.ok) return missingValuesRefusal(rendered.error.missing, meta);
  const whatsappTemplate =
    live && tpl.whatsappTemplateName && tpl.whatsappLanguage
      ? {
          name: tpl.whatsappTemplateName,
          language: tpl.whatsappLanguage,
          parameters: templateParameters(tpl.body, recipient),
        }
      : null;
  const parts = channel === 'whatsapp' ? templateParts(tpl.whatsappComponents, null) : null;
  return {
    body: rendered.value,
    whatsappTemplate,
    parts,
    priceCategory: templatePriceCategory(channel, tpl.whatsappCategory),
  };
}

async function lockConversation(tx: Tx, id: string): Promise<ConversationRow | undefined> {
  const [row] = await tx
    .select()
    .from(conversation)
    .where(eq(conversation.id, id))
    .limit(1)
    .for('update');
  return row;
}

/**
 * The message (with its template's name, files, reactions and quoted message) as JSON, inside the
 * caller's tenant transaction.
 */
export async function loadMessageJson(
  tx: Tx,
  env: Env,
  id: string,
): Promise<MessageJson | undefined> {
  const [row] = await tx
    .select({ message, templateName: messageTemplate.name })
    .from(message)
    .leftJoin(
      messageTemplate,
      and(
        eq(messageTemplate.id, message.templateId),
        eq(messageTemplate.organizationId, message.organizationId),
      ),
    )
    .where(eq(message.id, id))
    .limit(1);
  if (!row) return undefined;
  const replies = new Map<string, string>();
  if (row.message.replyToMessageId) replies.set(row.message.id, row.message.replyToMessageId);
  const extras = await loadMessageExtras(tx, env, [row.message.id], replies);
  return messageJson(row.message, row.templateName, extras.get(row.message.id));
}

/**
 * An automatic answer to a keyword (`sendKeywordReply`): at most one on a conversation within
 * `withinMs` of `now`, among sends whose clientMessageId starts with `clientIdPrefix`. Checked
 * under the conversation's lock, so two keywords at once still get one answer.
 */
export interface KeywordReply {
  clientIdPrefix: string;
  withinMs: number;
  now: Date;
}

/** The latest keyword answer on the conversation within the window, if any. */
async function recentKeywordReply(tx: Tx, env: Env, conversationId: string, limit: KeywordReply) {
  const [row] = await tx
    .select({ id: message.id })
    .from(message)
    .where(
      and(
        eq(message.conversationId, conversationId),
        eq(message.direction, 'outbound'),
        like(message.clientMessageId, `${limit.clientIdPrefix}%`),
        gt(message.createdAt, new Date(limit.now.getTime() - limit.withinMs)),
      ),
    )
    .orderBy(desc(message.createdAt))
    .limit(1);
  return row ? loadMessageJson(tx, env, row.id) : undefined;
}

async function existingByClientId(tx: Tx, env: Env, clientMessageId: string) {
  const [row] = await tx
    .select({ id: message.id })
    .from(message)
    .where(eq(message.clientMessageId, clientMessageId))
    .limit(1);
  return row ? loadMessageJson(tx, env, row.id) : undefined;
}

interface Gated {
  conv: ConversationRow;
  sender: Sender;
  provider: MessagingProvider;
  to: string;
  body: string;
  templateId: string | null;
  whatsappTemplate: WhatsAppTemplateRef | null;
  templateParts: TemplateParts | null;
  /** What the message is charged as; WhatsApp free text, inside its window, is a service message. */
  priceCategory: MessagePriceCategory | null;
  attachment: { id: string; kind: AttachmentKind; fileName: string | null } | null;
  reply: { id: string; channelMessageId: string } | null;
}

const ATTACHMENT_ID_PATTERN = /^ma_[0-9a-f]{32}$/;
const MESSAGE_ID_PATTERN = /^mg_[0-9a-f]{32}$/;

const attachmentRefusal = (reason: string, text: string) =>
  refuse('denied', reason, 422, 'validation_error', text);

/** The draft file to send: uploaded to this conversation, stored, and not sent before. */
async function resolveAttachment(
  tx: Tx,
  conv: ConversationRow,
  attachmentId: string,
): Promise<Gated['attachment'] | Refusal> {
  if (conv.channel !== 'whatsapp') {
    return attachmentRefusal('attachment_channel', 'Files can be sent on WhatsApp only.');
  }
  if (!ATTACHMENT_ID_PATTERN.test(attachmentId)) {
    return refuse('not_found', 'attachment_not_found', 404, 'not_found', 'File not found.');
  }
  const [row] = await tx
    .select()
    .from(messageAttachment)
    .where(eq(messageAttachment.id, attachmentId))
    .limit(1)
    .for('update');
  if (!row || row.conversationId !== conv.id || row.direction !== 'outbound') {
    return refuse('not_found', 'attachment_not_found', 404, 'not_found', 'File not found.');
  }
  if (row.messageId !== null) {
    return attachmentRefusal('attachment_used', 'This file was already sent. Upload it again.');
  }
  if (row.status !== 'stored' || row.kind === 'sticker') {
    return attachmentRefusal('attachment_not_ready', 'This file is not ready to send.');
  }
  return { id: row.id, kind: row.kind, fileName: row.fileName };
}

/** The message to quote: in this conversation, and one WhatsApp lets us reply to. */
async function resolveReply(
  tx: Tx,
  conv: ConversationRow,
  replyToMessageId: string,
): Promise<Gated['reply'] | Refusal> {
  const missing = refuse('not_found', 'reply_not_found', 404, 'not_found', 'Message not found.');
  if (!MESSAGE_ID_PATTERN.test(replyToMessageId)) return missing;
  const [row] = await tx
    .select({
      id: message.id,
      conversationId: message.conversationId,
      channel: message.channel,
      direction: message.direction,
      channelMessageId: message.channelMessageId,
    })
    .from(message)
    .where(eq(message.id, replyToMessageId))
    .limit(1);
  if (!row || row.conversationId !== conv.id) return missing;
  if (!isReplyable(row) || row.channelMessageId === null) {
    return refuse(
      'denied',
      'reply_not_replyable',
      422,
      'validation_error',
      "This message can't be replied to.",
    );
  }
  return { id: row.id, channelMessageId: row.channelMessageId };
}

/** Composer, provider and template checks for a locked conversation. */
async function checkSend(
  tx: Tx,
  deps: SendDeps,
  conv: ConversationRow,
  input: SendInput,
  keywordReply: boolean,
): Promise<Gated | Refusal> {
  const wantsTemplate = input.templateId !== undefined;
  const credential = await hasTelnyxCredential(tx);
  const attachment =
    input.attachmentId === undefined ? null : await resolveAttachment(tx, conv, input.attachmentId);
  if (attachment && 'kind' in attachment && attachment.kind === 'refused') return attachment;
  const reply =
    input.replyToMessageId === undefined
      ? null
      : await resolveReply(tx, conv, input.replyToMessageId);
  if (reply && 'kind' in reply) return reply;
  const composers = await composerFor(tx, deps.env, [conv], new Date(), credential, {
    keywordReply,
  });
  const state = composers.get(conv.id);
  if (!state) throw new Error('composer state missing');
  const gated = gate(state, wantsTemplate);
  if (gated) return gated;

  const sender = await senderFor(tx, deps.env, conv.channel, credential);
  const provider =
    deps.provider !== undefined
      ? deps.provider
      : sender
        ? await messagingProviderFor(tx, sender, deps.env, deps.fetch)
        : null;
  if (!sender || !provider) {
    return refuse(
      'denied',
      'live_disabled',
      422,
      'send_paused',
      `Sending is paused: ${PAUSED_COPY.live_disabled}`,
    );
  }

  const [recipient] = await tx
    .select({
      phone: contact.phoneE164,
      displayName: contact.displayName,
      company: contact.company,
    })
    .from(contact)
    .where(eq(contact.id, conv.contactId))
    .limit(1);
  if (!recipient) return conversationNotFound('contact_missing');
  // A number the edition sells no message to is refused here, before the registration check
  // below, so an approved sender never sends it at the flat rate, and a sender whose registration
  // governs only US numbers does not answer "registration pending" for it. (A sender whose
  // registration governs every recipient was already paused by the composer state above.)
  if (messageRefused(deps.env, { channel: conv.channel, toE164: recipient.phone })) {
    return refuse(
      'denied',
      'destination_refused',
      422,
      'not_textable',
      destinationRefusedMessage(conv.channel),
    );
  }
  // The composer read the contact's number in a query of its own: decide the registration again on
  // the number this send goes to, so a number changed in between never skips it.
  const held = registrationHold({
    channel: conv.channel,
    registrationStatus: sender.registrationStatus,
    recipientE164: recipient.phone,
    usRegistrationOnly:
      conv.channel === 'sms' && sender.registrationStatus !== 'approved'
        ? await smsRegistrationUsOnly(tx, deps.env)
        : true,
  });
  if (held) {
    return refuse('denied', held, 422, 'send_paused', `Sending is paused: ${PAUSED_COPY[held]}`);
  }

  if (input.templateId !== undefined) {
    const tpl = await resolveTemplate(
      tx,
      input.templateId,
      conv.channel,
      placeholderFields(recipient),
      sender.provider === 'telnyx',
      input.templateFields,
    );
    if ('kind' in tpl) return tpl;
    return {
      conv,
      sender,
      provider,
      to: recipient.phone,
      body: tpl.body,
      templateId: input.templateId,
      whatsappTemplate: tpl.whatsappTemplate,
      templateParts: tpl.parts,
      priceCategory: tpl.priceCategory,
      attachment: null,
      reply: null,
    };
  }
  return {
    conv,
    sender,
    provider,
    to: recipient.phone,
    body: input.body ?? '',
    templateId: null,
    whatsappTemplate: null,
    templateParts: null,
    priceCategory: conv.channel === 'whatsapp' ? 'service' : null,
    attachment: attachment as Gated['attachment'],
    reply,
  };
}

/** The provider request to store with the message. */
function payloadOf(checked: Gated, origin: string | null): DispatchPayload {
  const { attachment } = checked;
  return {
    channel: checked.conv.channel,
    from: checked.sender.address,
    to: checked.to,
    ...(checked.body.length > 0 || !attachment ? { body: checked.body } : {}),
    ...(checked.templateId ? { templateId: checked.templateId } : {}),
    ...(checked.whatsappTemplate ? { template: checked.whatsappTemplate } : {}),
    ...(attachment && attachment.kind !== 'sticker'
      ? {
          media: {
            attachmentId: attachment.id,
            kind: attachment.kind,
            ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
          },
        }
      : {}),
    ...(checked.reply ? { replyTo: checked.reply.channelMessageId } : {}),
    ...(attachment && origin ? { origin } : {}),
  };
}

/**
 * Step 1 of a send, in one tenant transaction: lock the conversation, answer a replay, recompute
 * the composer, reserve the message's cost, insert the queued message and audit it. A refusal
 * returns before anything else is written (its audit, and an opened wallet, commit alone).
 */
async function prepare(
  tx: Tx,
  deps: SendDeps,
  conversationId: string,
  input: SendInput,
  keywordReply: KeywordReply | null,
): Promise<Prepared> {
  const { tenant } = deps;
  const conv = await lockConversation(tx, conversationId);
  if (!conv) return conversationNotFound('conversation_not_found');

  // After the lock: a concurrent send of the same clientMessageId has committed by now.
  const replay = await existingByClientId(tx, deps.env, input.clientMessageId);
  if (replay) return { kind: 'replayed', message: replay };

  // One keyword answer per window: an earlier one answers this one too.
  if (keywordReply) {
    const recent = await recentKeywordReply(tx, deps.env, conv.id, keywordReply);
    if (recent) return { kind: 'replayed', message: recent };
  }

  const checked = await checkSend(tx, deps, conv, input, keywordReply !== null);
  if ('kind' in checked) return checked;

  if (input.expectedPriceMicros !== undefined) {
    const price = messagePriceMicros(deps.env, {
      channel: conv.channel,
      category: checked.priceCategory,
      toE164: checked.to,
    });
    if (price !== input.expectedPriceMicros) {
      return refuse('denied', 'price_changed', 409, 'price_changed', PRICE_CHANGED_MESSAGE, {
        expectedMicros: input.expectedPriceMicros,
        priceMicros: price,
      });
    }
  }

  const messageId = newId('mg');
  const cost = await (deps.cost ?? ledgerMessageCost(deps.env)).beforeSend(tx, {
    orgId: tenant.orgId,
    actorUserId: tenant.userId,
    channel: conv.channel,
    messageId,
    provider: checked.sender.provider,
    toE164: checked.to,
    category: checked.priceCategory,
  });
  if (!cost.ok) {
    return refuse('denied', cost.reason, 402, 'spend_blocked', SPEND_COPY[cost.reason]);
  }

  await insertMessage(tx, {
    id: messageId,
    orgId: tenant.orgId,
    conversation: conv,
    direction: 'outbound',
    body: checked.body,
    status: 'queued',
    provider: checked.sender.provider,
    clientMessageId: input.clientMessageId,
    templateId: checked.templateId,
    templateParts: checked.templateParts,
    authorUserId: tenant.userId,
    occurredAt: new Date(),
    replyToMessageId: checked.reply?.id ?? null,
    dispatchPayload: payloadOf(checked, publicOrigin(deps.env, deps.requestUrl)),
    attachmentKind: checked.attachment?.kind ?? null,
  });
  if (checked.attachment) {
    await tx
      .update(messageAttachment)
      .set({ messageId })
      .where(
        and(eq(messageAttachment.id, checked.attachment.id), isNull(messageAttachment.messageId)),
      );
  }
  // Never the body or the phone number: they are PII.
  await insertMessagingAudit(tx, tenant, {
    action: 'message.send',
    entityType: 'message',
    outcome: 'allowed',
    entityId: messageId,
    metadata: {
      conversationId: conv.id,
      channel: conv.channel,
      templateId: checked.templateId,
      provider: checked.sender.provider,
      ...(checked.attachment
        ? { attachmentId: checked.attachment.id, kind: checked.attachment.kind }
        : {}),
      ...(checked.reply ? { replyToMessageId: checked.reply.id } : {}),
      ...(keywordReply ? { keywordReply: true } : {}),
    },
  });
  const queued = await loadMessageJson(tx, deps.env, messageId);
  if (!queued) throw new Error('queued message vanished');
  return {
    kind: 'ready',
    messageId,
    conversationId: conv.id,
    provider: checked.provider,
    queued,
  };
}

const MEDIA_LINK_UNAVAILABLE = {
  code: 'provider_rejected',
  message: "Files can't be sent until the API's public address (API_PUBLIC_ORIGIN) is set.",
  retryable: false,
} as const;

/** Outside any transaction: hand the stored request to the provider. Never throws. */
async function callProvider(
  env: Env,
  orgId: string,
  messageId: string,
  payload: DispatchPayload,
  provider: MessagingProvider,
): Promise<ProviderSendResult> {
  const base = { orgId, from: payload.from, to: payload.to, idempotencyKey: messageId };
  try {
    let media: OutboundMedia | undefined;
    if (payload.media) {
      if (!payload.origin) return { ok: false, failure: { ...MEDIA_LINK_UNAVAILABLE } };
      const link = await signedMediaUrl(env, {
        attachmentId: payload.media.attachmentId,
        orgId,
        seconds: PROVIDER_LINK_SECONDS,
        origin: payload.origin,
      });
      media = {
        kind: payload.media.kind,
        link: link.url,
        ...(payload.media.fileName ? { fileName: payload.media.fileName } : {}),
      };
    }
    const accepted =
      payload.channel === 'sms'
        ? await provider.sendSms({ ...base, body: payload.body ?? '' })
        : await provider.sendWhatsApp({
            ...base,
            ...(payload.body !== undefined ? { body: payload.body } : {}),
            ...(payload.templateId ? { templateId: payload.templateId } : {}),
            ...(payload.template ? { template: payload.template } : {}),
            ...(media ? { media } : {}),
            ...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
          });
    return { ok: true, providerMessageId: accepted.providerMessageId };
  } catch (error) {
    const failure = error instanceof TelnyxMessagingError ? error.failure : undefined;
    // Ids and codes only: the provider error may echo the body or the number.
    logger.warn('messaging.provider_send_failed', {
      messageId,
      channel: payload.channel,
      errorName: error instanceof Error ? error.name : typeof error,
      ...(failure ? { failureCode: failure.code } : {}),
    });
    return failure ? { ok: false, failure } : { ok: false };
  }
}

export interface DispatchDeps {
  env: Env;
  orgId: string;
  /** A database handle to use; absent, one is opened (and closed) for this dispatch. */
  db?: Database;
  /** The provider prepared by the send; absent, it is built from the channel's sender. */
  provider?: MessagingProvider | null;
  fetch?: typeof fetch;
}

/**
 * Claims a queued message and sends it: the one place a message reaches the provider. The claim
 * (`dispatch_claimed_at` set while null, status queued) lets exactly one worker call the provider,
 * whatever runs it: the send's `waitUntil` or the sweep. The result is recorded and published.
 * Returns the message after the send, or undefined when someone else claimed it.
 */
export async function dispatchMessage(
  deps: DispatchDeps,
  messageId: string,
): Promise<MessageJson | undefined> {
  const handle = deps.db ? null : createDb(connectionString(deps.env));
  const db = deps.db ?? (handle as NonNullable<typeof handle>).db;
  try {
    const claimed = await withTenant(db, deps.orgId, async (tx) => {
      const [row] = await tx
        .update(message)
        .set({ dispatchClaimedAt: sql`now()` })
        .where(
          and(
            eq(message.id, messageId),
            isNull(message.dispatchClaimedAt),
            eq(message.status, 'queued'),
            sql`${message.dispatchPayload} is not null`,
          ),
        )
        .returning();
      if (!row) return undefined;
      const provider =
        deps.provider !== undefined ? deps.provider : await providerForMessage(tx, deps, row);
      return { row, provider };
    });
    if (!claimed) return undefined;
    const payload = claimed.row.dispatchPayload as DispatchPayload;
    const result = claimed.provider
      ? await callProvider(deps.env, deps.orgId, messageId, payload, claimed.provider)
      : ({ ok: false } as const);
    // The provider has answered, so this transaction must land: a lost deadlock or serialization
    // failure would otherwise leave the message queued with its hold reserved for good (an
    // opted_out result locks the contact first, then the message, as the other consent writers
    // do). Recording a result is idempotent, so a retry posts nothing twice.
    const sent = await retryOnConflict(() =>
      withTenant(db, deps.orgId, async (tx) => {
        await recordProviderResult(tx, messageId, result, includedUsageOf(deps.env));
        return loadMessageJson(tx, deps.env, messageId);
      }),
    );
    if (!sent) throw new Error('sent message vanished');
    await publishMessage(deps.env, deps.orgId, sent);
    return sent;
  } finally {
    await handle?.close().catch((error: unknown) => logger.warn('db.close_failed', { error }));
  }
}

/** The provider of a queued message's channel, for a dispatch that was not handed one. */
async function providerForMessage(
  tx: Tx,
  deps: DispatchDeps,
  row: Message,
): Promise<MessagingProvider | null> {
  const sender = await senderFor(tx, deps.env, row.channel);
  return sender ? messagingProviderFor(tx, sender, deps.env, deps.fetch) : null;
}

/** Tells the Desk a message (and its conversation's summary) changed. Best effort. */
export async function publishMessage(env: Env, orgId: string, json: MessageJson): Promise<void> {
  await publish(env, orgId, {
    type: 'message.updated',
    data: { conversationId: json.conversationId, message: json },
  });
  await publish(env, orgId, {
    type: 'conversation.updated',
    data: { conversationId: json.conversationId },
  });
}

function insertRefusalAudit(tx: Tx, tenant: AuditActor, entityId: string | null, refusal: Refusal) {
  return insertMessagingAudit(tx, tenant, {
    action: 'message.send',
    entityType: 'conversation',
    outcome: refusal.outcome,
    entityId,
    metadata: { reason: refusal.reason, ...refusal.metadata },
  });
}

/**
 * Sends a free-text or template message on a conversation. Idempotent per organization on
 * `clientMessageId`: a repeat (even a concurrent one) answers the existing message and never
 * calls the provider again. The provider call happens outside every database transaction.
 */
/** A template message as it would be sent now, and what it would hold from the wallet. */
export interface TemplatePreview {
  /** The body as the recipient gets it, every field and blank filled in. */
  body: string;
  /** A WhatsApp template's header, footer and buttons (with the links they open), or null. */
  parts: TemplateParts | null;
  /** What the send holds from the wallet, in micros, unless an included text covers it. */
  priceMicros: number;
  /** True on SMS, where a plan's included texts may cover the message instead. */
  mayBeIncluded: boolean;
}

export type PreviewResult = { kind: 'preview'; preview: TemplatePreview } | SendError;

/**
 * The template message a send of these values would store and hand to the provider, through the
 * very checks a send runs (consent, the WhatsApp window, the sender, the template's approval and
 * its values), without locking, holding or writing anything. A refusal is the one the send would
 * give, without its audit row: a preview is a read.
 */
export async function previewTemplate(
  deps: SendDeps,
  conversationId: string,
  input: { templateId: string; templateFields?: Record<string, string> },
): Promise<PreviewResult> {
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
    return conversationNotFound('malformed_id').error;
  }
  return withTenant(deps.db, deps.tenant.orgId, async (tx) => {
    const [conv] = await tx
      .select()
      .from(conversation)
      .where(eq(conversation.id, conversationId))
      .limit(1);
    if (!conv) return conversationNotFound('conversation_not_found').error;
    const checked = await checkSend(
      tx,
      deps,
      conv,
      {
        clientMessageId: 'preview',
        templateId: input.templateId,
        ...(input.templateFields ? { templateFields: input.templateFields } : {}),
      },
      false,
    );
    if ('kind' in checked) return checked.error;
    return {
      kind: 'preview',
      preview: {
        body: checked.body,
        parts: checked.templateParts,
        priceMicros: messagePriceMicros(deps.env, {
          channel: conv.channel,
          category: checked.priceCategory,
          toE164: checked.to,
        }),
        mayBeIncluded: conv.channel === 'sms',
      },
    } as const;
  });
}

export async function sendMessage(
  deps: SendDeps & { tenant: Tenant },
  conversationId: string,
  input: SendInput,
): Promise<SendResult> {
  return send(deps, conversationId, input, null);
}

/**
 * KNOQRA's automatic answer to a keyword the contact just texted (the HELP reply), as a plain text
 * on the conversation, sent by no one. The same path as a person's send: idempotent on
 * `clientMessageId`, charged to the wallet like any text, and refused by every rule a send meets
 * (consent withdrawn, opted out or Do not contact, the sender, the country, US texting
 * registration, the wallet). Only a missing consent record does not hold it back: the contact
 * just texted. At most one per `limit` window on the conversation: inside it, the earlier answer
 * comes back as `replayed` and nothing is sent. Dispatched before it returns.
 */
export async function sendKeywordReply(
  deps: Omit<SendDeps, 'tenant' | 'background'> & { orgId: string },
  conversationId: string,
  input: { clientMessageId: string; body: string },
  limit: KeywordReply,
): Promise<SendResult> {
  const { orgId, ...rest } = deps;
  return send({ ...rest, tenant: { orgId, userId: null } }, conversationId, input, limit);
}

async function send(
  deps: SendDeps,
  conversationId: string,
  input: SendInput,
  keywordReply: KeywordReply | null,
): Promise<SendResult> {
  const { db, tenant } = deps;
  const hasTemplate = input.templateId !== undefined;
  const hasContent = input.body !== undefined || input.attachmentId !== undefined;
  if (hasTemplate === hasContent) {
    throw new TypeError('sendMessage needs a template, or a body and/or a file');
  }
  if (hasTemplate && input.replyToMessageId !== undefined) {
    throw new TypeError('a template send cannot quote a message');
  }
  if (!hasTemplate && input.expectedPriceMicros !== undefined) {
    throw new TypeError('an expected price needs a template');
  }
  if (!hasTemplate && input.templateFields !== undefined) {
    throw new TypeError('template values need a template');
  }
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
    const refusal = conversationNotFound('malformed_id');
    await withTenant(db, tenant.orgId, (tx) => insertRefusalAudit(tx, tenant, null, refusal));
    return refusal.error;
  }

  let prepared: Prepared;
  try {
    // A send locks the conversation, then the contact; a contact merge locks them the other way
    // round. Postgres aborts the loser of that deadlock, and this whole transaction (the ledger
    // hold included) rolled back, so it is safe to run once more.
    prepared = await retryOnConflict(() =>
      withTenant(db, tenant.orgId, async (tx) => {
        const step = await prepare(tx, deps, conversationId, input, keywordReply);
        // A refusal wrote nothing else, so its audit commits alone in this transaction.
        if (step.kind === 'refused') await insertRefusalAudit(tx, tenant, conversationId, step);
        return step;
      }),
    );
  } catch (error) {
    // Lost the insert race to a send of the same clientMessageId on another conversation.
    if (!isUniqueViolation(error, CLIENT_MESSAGE_ID_UNIQUE)) throw error;
    const existing = await withTenant(db, tenant.orgId, (tx) =>
      existingByClientId(tx, deps.env, input.clientMessageId),
    );
    if (!existing) throw error;
    return { kind: 'replayed', message: existing };
  }

  if (prepared.kind === 'replayed') return prepared;
  if (prepared.kind === 'refused') return prepared.error;

  const dispatchDeps: DispatchDeps = {
    env: deps.env,
    orgId: tenant.orgId,
    provider: prepared.provider,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  };
  if (deps.background) {
    // Answer now; the provider send runs after the response, on its own database handle (the
    // request's closes with the response).
    deps.background(
      (async () => {
        await publishMessage(deps.env, tenant.orgId, prepared.queued);
        await dispatchMessage(dispatchDeps, prepared.messageId);
      })().catch((error: unknown) =>
        logger.error('messaging.dispatch_failed', { messageId: prepared.messageId, error }),
      ),
    );
    return { kind: 'created', message: prepared.queued };
  }
  const sent = await dispatchMessage({ ...dispatchDeps, db }, prepared.messageId);
  return { kind: 'created', message: sent ?? prepared.queued };
}
