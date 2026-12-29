import type { components } from '@knoqra/api-client';
import { ApiError } from './api';
import { type DayGroup, groupByDay } from './contact360';
import { GET_NUMBER_ANCHOR, GET_NUMBER_LABEL, type PhoneLine } from './setup-steps';
import { SMS_RECEIVE_ONLY } from './sms-status';
import { isOwnerOrAdmin } from './wallet-form';

// Pure inbox helpers. Each takes an explicit `now`, and a `timeZone` where it formats a clock time,
// so the output is the same wherever the tests run.

export type ComposerState = components['schemas']['Composer'];
export type MessageStatus = components['schemas']['Message']['status'];
export type MessageError = components['schemas']['Message']['error'];
export type InboxChannel = 'sms' | 'whatsapp';
type Sender = components['schemas']['MessagingSender'];
type Template = components['schemas']['MessageTemplate'];
export type StateTone = 'ok' | 'warn' | 'bad';

const MINUTE_MS = 60_000;
const WINDOW_MS = 24 * 60 * MINUTE_MS;

export const CHANNEL_LABEL: Record<InboxChannel, string> = { sms: 'SMS', whatsapp: 'WhatsApp' };

function closedAt(expiresAt: string, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).formatToParts(new Date(expiresAt));
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('weekday')} ${pick('hour')}:${pick('minute')}`;
}

/** The WhatsApp service window: time left while open, when it closed, or that nothing came in yet. */
export function windowLabel(expiresAt: string | null, now: Date, timeZone?: string): string {
  if (expiresAt === null) return 'No inbound yet';
  const left = new Date(expiresAt).getTime() - now.getTime();
  if (left <= 0) return `Closed ${closedAt(expiresAt, timeZone)}`;
  const minutes = Math.floor(left / MINUTE_MS);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} h ${minutes % 60} m left` : `${minutes} m left`;
}

/** The share of the 24 h window still open, from 0 to 100. */
export function windowPercent(expiresAt: string | null, now: Date): number {
  if (expiresAt === null) return 0;
  const left = new Date(expiresAt).getTime() - now.getTime();
  return Math.round(Math.min(1, Math.max(0, left / WINDOW_MS)) * 100);
}

const STATUS_TEXT: Record<Exclude<MessageStatus, 'failed'>, string> = {
  queued: 'SENDING…',
  sent: 'SENT',
  delivered: 'DELIVERED',
  read: 'READ',
  received: 'RECEIVED',
};

export function statusMeta(status: MessageStatus, error: MessageError): string {
  if (status !== 'failed') return STATUS_TEXT[status];
  return error ? `FAILED · ${error.message}` : 'FAILED';
}

const BLOCKED_LABEL: Partial<Record<ComposerState['reason'], string>> = {
  opted_out: 'Opted out',
  do_not_contact: 'Do not contact',
  revoked: 'Consent revoked',
  consent_required: 'Needs consent',
  sender_id: 'Receive only',
};

/** The one-line state shown beside the dot on a thread row. */
export function threadState(
  channel: InboxChannel,
  composer: ComposerState,
  now: Date,
  timeZone?: string,
): { label: string; tone: StateTone } {
  switch (composer.mode) {
    case 'free':
      return {
        label:
          channel === 'whatsapp' ? windowLabel(composer.windowExpiresAt, now, timeZone) : 'Ready',
        tone: 'ok',
      };
    case 'template_only':
      return { label: 'Template needed', tone: 'warn' };
    case 'paused':
      return { label: 'Sending paused', tone: 'warn' };
    case 'blocked':
      return { label: BLOCKED_LABEL[composer.reason] ?? 'Blocked', tone: 'bad' };
  }
}

interface Copy {
  title: string;
  body: string;
}

const NONE: Copy = { title: '', body: '' };

/**
 * A workspace on KNOQRA's numbers has no US registration yet. Texts to Canada and other countries
 * send; only texts to US phones wait (the composer holds just those).
 */
const RECEIVE_ONLY_SMS: Copy = {
  title: 'Texts to US phones are on hold',
  body: 'Texts to Canada and other countries send. Texts to US phones need US registration, which KNOQRA numbers do not have yet. Replies still arrive.',
};

function pausedCopy(
  channel: InboxChannel,
  reason: ComposerState['reason'],
  line: PhoneLine,
  receiveOnly: boolean,
): Copy {
  const name = CHANNEL_LABEL[channel];
  const registration = reason === 'registration_pending' || reason === 'registration_rejected';
  // Every text is held, whoever it is to (the senders list says so): nothing about other countries.
  if (channel === 'sms' && receiveOnly && registration) {
    return { title: SMS_RECEIVE_ONLY.title, body: SMS_RECEIVE_ONLY.body };
  }
  if (channel === 'sms' && line === 'edition_number' && registration) return RECEIVE_ONLY_SMS;
  switch (reason) {
    case 'registration_pending':
      return channel === 'sms'
        ? {
            title: 'Texts to US phones are on hold',
            body: 'Texts to Canada and other countries send. Texts to US phones send once your US registration is approved. Check it under Channels.',
          }
        : {
            title: 'WhatsApp sending paused · approval',
            body: 'Inbound WhatsApp is received and kept. Sending starts when Meta approves your WhatsApp Business number.',
          };
    case 'registration_rejected':
      return {
        title: 'Registration rejected',
        body: `The ${name} registration was not approved. See Channels for what to fix.`,
      };
    case 'live_disabled':
      return line === 'own_provider'
        ? {
            title: 'Live sending is off',
            body: 'Connect your phone provider in Settings to send for real.',
          }
        : {
            title: 'Live sending is off',
            body:
              line === 'get_number'
                ? 'Get a KNOQRA number to send for real. Replies still arrive.'
                : 'Live sending is off for this workspace. Replies still arrive.',
          };
    default:
      return {
        title: `${name} isn't enabled yet`,
        body: `Enable ${name} under Channels to send. Inbound replies still arrive.`,
      };
  }
}

function blockedCopy(channel: InboxChannel, reason: ComposerState['reason']): Copy {
  switch (reason) {
    case 'opted_out':
      return {
        title: 'Opted out · messages blocked',
        body: 'They replied STOP. Messages stay blocked until they reply START.',
      };
    case 'do_not_contact':
      return {
        title: 'Do not contact · messages blocked',
        body: 'Do not contact. Policy, not a task.',
      };
    case 'revoked':
      return {
        title: 'Consent revoked · messages blocked',
        body: 'Record new consent on the contact before messaging.',
      };
    case 'sender_id':
      return {
        title: 'Receive only · short code or sender ID',
        body: "KNOQRA can't text short codes or sender IDs. Messages from this sender still arrive here.",
      };
    default:
      return {
        title: 'Needs consent before messaging',
        body: `Record that this contact agreed to receive ${CHANNEL_LABEL[channel]} before you send.`,
      };
  }
}

/**
 * The title and explanation for a composer that cannot send freely. `line` is the workspace's
 * `PhoneLine`: only a workspace with its own provider account is asked to connect one.
 * `receiveOnly` is `smsReceiveOnly` of the senders list: every text is held back.
 */
export function composerCopy(
  channel: InboxChannel,
  composer: ComposerState,
  line: PhoneLine = 'own_provider',
  receiveOnly = false,
): Copy {
  switch (composer.mode) {
    case 'free':
      return NONE;
    case 'template_only':
      return {
        title: 'Window closed · templates only',
        body: "WhatsApp allows only approved templates more than 24 hours after the contact's last message.",
      };
    case 'paused':
      return pausedCopy(channel, composer.reason, line, receiveOnly);
    case 'blocked':
      return blockedCopy(channel, composer.reason);
  }
}

export interface ComposerLink {
  label: string;
  to: '/settings' | '/numbers';
  hash: string;
}

/**
 * Where the composer points when it cannot send: live sending starts with the phone provider
 * connection (Settings › Connectors), or, where the edition provides numbers and the workspace has
 * none, with getting one on the Numbers page. Nothing to link once it runs on the edition's number.
 */
export function composerLink(
  composer: ComposerState,
  line: PhoneLine = 'own_provider',
): ComposerLink | null {
  if (composer.mode !== 'paused' || composer.reason !== 'live_disabled') return null;
  if (line === 'own_provider') {
    return { label: 'Connect your phone provider', to: '/settings', hash: 'connectors' };
  }
  return line === 'get_number'
    ? { label: GET_NUMBER_LABEL, to: '/numbers', hash: GET_NUMBER_ANCHOR }
    : null;
}

/** The sender card: which number sends, and whether anything leaves KNOQRA. */
export function senderSummary(
  sender: Pick<Sender, 'sandbox' | 'address' | 'liveEnabled' | 'registrationStatus'>,
): { title: string; note: string } {
  if (sender.sandbox) {
    return {
      title: 'Sandbox sender',
      note: 'Messages stay inside KNOQRA. Nothing reaches a real phone.',
    };
  }
  return { title: sender.address, note: telnyxNote(sender) };
}

const REGISTRATION_NOTE: Record<Sender['registrationStatus'], string> = {
  not_started: 'Registration not started',
  pending: 'Registration pending',
  approved: 'Live',
  rejected: 'Registration rejected',
};

/** "Live" only when live sending is on and the registration is approved, as the composer gates. */
function telnyxNote(sender: Pick<Sender, 'liveEnabled' | 'registrationStatus'>): string {
  return sender.liveEnabled ? REGISTRATION_NOTE[sender.registrationStatus] : 'Live sending off';
}

/**
 * The live sender control is for owners and admins with a saved Telnyx connection, and only on a
 * deployment that sends through Telnyx at all.
 */
export function showLiveSender(input: {
  role: string | undefined;
  hasConnection: boolean;
  liveAvailable: boolean;
}): boolean {
  return input.liveAvailable && input.hasConnection && isOwnerOrAdmin(input.role);
}

/**
 * A pending WhatsApp template with its Meta name and language can be marked approved by hand only
 * while no live WhatsApp sender reads Meta's verdict for it (the sandbox, or no sender yet).
 */
export function canMarkApproved(template: Template, liveWhatsApp = false): boolean {
  return (
    !liveWhatsApp &&
    template.channel === 'whatsapp' &&
    template.approvalStatus === 'pending' &&
    template.archivedAt === null &&
    template.whatsappStatus === null &&
    Boolean(template.whatsappTemplateName && template.whatsappLanguage)
  );
}

/** A template's state as the templates list shows it. */
export function templateStatus(template: Template): {
  tone: 'ok' | 'warn' | 'bad';
  label: string;
} {
  if (template.whatsappStatus === 'NOT_FOUND') {
    return { tone: 'warn', label: 'Not in your WhatsApp account' };
  }
  switch (template.approvalStatus) {
    case 'approved':
      return { tone: 'ok', label: 'Approved' };
    case 'rejected':
      return { tone: 'bad', label: 'Rejected' };
    case 'paused':
      return { tone: 'warn', label: 'Paused by Meta' };
    case 'disabled':
      return { tone: 'bad', label: 'Turned off by Meta' };
    default:
      return template.whatsappStatus
        ? { tone: 'warn', label: 'In review at Meta' }
        : { tone: 'warn', label: 'Pending' };
  }
}

/** Meta's rejection reason in plain words ("INVALID_FORMAT" reads "Invalid format"), or null. */
export function rejectionReasonText(reason: string | null): string | null {
  const words = reason?.trim().replaceAll('_', ' ').toLowerCase();
  if (!words || words === 'none') return null;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A template the composer can offer: approved, not archived, and with no blank KNOQRA can't fill
 * in. Blanks the person sending fills in (`sendFields`) are asked for before it is sent.
 */
export function isSendableTemplate(template: Template): boolean {
  return (
    template.approvalStatus === 'approved' &&
    template.archivedAt === null &&
    !template.unsupportedFields
  );
}

export type TemplateSendField = components['schemas']['MessageTemplateSendField'];

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const BREAK_OR_TAB = /[\t\r\n\u0085\u2028\u2029]/;

/**
 * What is wrong with each typed template value, by field key; empty when they can all be sent.
 * The same checks as the API's (which also checks that a link value keeps the link's address).
 */
export function templateValueErrors(
  fields: readonly TemplateSendField[],
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = values[field.key]?.trim() ?? '';
    const name = field.label;
    let problem: string | null = null;
    if (value === '') problem = `Fill in ${name.charAt(0).toLowerCase()}${name.slice(1)}.`;
    else if (CONTROL.test(value)) problem = `${name} has characters that can't be sent.`;
    else if (BREAK_OR_TAB.test(value)) problem = `${name} can't have line breaks or tabs.`;
    else if (field.part === 'button' && /\s/.test(value)) problem = `${name} can't have spaces.`;
    else if (field.part !== 'button' && / {5,}/.test(value)) {
      problem = `${name} can't have more than 4 spaces in a row.`;
    } else if (value.length > field.maxLength) {
      problem = `${name} can be at most ${field.maxLength} characters.`;
    }
    if (problem) errors[field.key] = problem;
  }
  return errors;
}

/** The typed values, trimmed, keyed as the send request wants them. */
export function templateValues(
  fields: readonly TemplateSendField[],
  values: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(fields.map((f) => [f.key, values[f.key]?.trim() ?? '']));
}

const LIVE_SENDER_COPY: Record<number, string> = {
  400: 'Add a caller ID to your phone connection in Settings first.',
  403: 'Only owners and admins can change senders.',
  409: "This number can't be used as a sender.",
  422: 'Connect your phone provider in Settings first.',
  502: 'Your phone provider could not be reached. Try again in a moment.',
};

/**
 * Who decides a live sender's registration status: nobody here. Both channels follow the phone
 * provider (US texting registration for SMS, Meta's approval for WhatsApp), read by the sync.
 */
export function liveSenderStatus(channel: InboxChannel): { settable: boolean; note: string } {
  return channel === 'whatsapp'
    ? { settable: false, note: 'Approval comes from your phone provider, checked automatically.' }
    : {
        settable: false,
        note: 'Registration status comes from your phone provider, checked automatically.',
      };
}

/** The refusals that are not a missing connection, told apart by the API's error code. */
const LIVE_SENDER_CODE_COPY: Record<string, string> = {
  credential_changed: 'Your phone connection changed. Try again.',
  number_not_synced: 'Sync your numbers in Numbers, then try again with an active number.',
  number_not_owned: "This number isn't in your connected account.",
  provider_auth: 'The saved API key was not accepted. Check it in Settings.',
  not_configured: "Live sending isn't available on this deployment.",
};

/** Our wording for a failed live sender change; never the server's text. */
export function liveSenderErrorCopy(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Something went wrong. Try again in a moment.';
  const byCode = error.code ? LIVE_SENDER_CODE_COPY[error.code] : undefined;
  return byCode ?? LIVE_SENDER_COPY[error.status] ?? 'Something went wrong. Try again in a moment.';
}

/** The Inbox pins day labels to the design's style ("MON 9 NOV"), whatever the browser locale. */
const DAY_LABEL_LOCALE = 'en-GB';

/** Thread items grouped by day, oldest first, labelled `TODAY`, `YESTERDAY` or `MON 9 NOV`. */
export function threadDayGroups<T extends { occurredAt: string }>(
  items: readonly T[],
  now: Date,
  timeZone?: string,
): DayGroup<T>[] {
  return groupByDay(items, now, timeZone, DAY_LABEL_LOCALE).map((group) => ({
    ...group,
    label: group.label.toUpperCase(),
  }));
}

/** "1.2 MB", "340 KB", "12 B": a file size as the Inbox shows it. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

/** "0:07", "12:30": a recording's length or position, in minutes and seconds. */
export function formatDuration(seconds: number): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** Words for a message whose only content is a file, used in reply quotes. */
export const ATTACHMENT_WORDS: Record<string, string> = {
  image: 'Photo',
  audio: 'Audio',
  voice: 'Voice message',
  video: 'Video',
  document: 'Document',
  sticker: 'Sticker',
};

/** A reply quote's line: the quoted text, else what it carried. */
export function quoteText(quote: { body: string; attachmentKind: string | null }): string {
  const text = quote.body.trim();
  if (text) return text;
  return quote.attachmentKind
    ? (ATTACHMENT_WORDS[quote.attachmentKind] ?? 'Attachment')
    : 'Message';
}

/** The emojis offered for a quick reaction. */
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'] as const;
