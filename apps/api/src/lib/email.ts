import type { Env } from '../env';
import { logger } from './logger';

/** One outgoing email. `text` is always set: every message has a plain-text version. */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Extra headers, such as List-Unsubscribe. */
  headers?: Record<string, string>;
  /** Files to attach, such as an invoice PDF. `content` is base64. */
  attachments?: EmailAttachment[];
  /**
   * Makes the send safe to repeat: Resend sends one email per key in 24 hours (its
   * `Idempotency-Key` header), so a retry after a timeout never mails twice. At most 256 characters.
   */
  idempotencyKey?: string;
}

/**
 * A send Resend refused: the HTTP status, and for 429 how many seconds Resend asked to wait (its
 * `Retry-After`), so a bulk sender can slow down. Never the response body or the message.
 */
export class EmailSendError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`Resend request failed with status ${status}`);
    this.name = 'EmailSendError';
  }
}

/** A `Retry-After` in seconds, or null when it is missing or not a small whole number. */
export function retryAfterOf(response: Response): number | null {
  const header = response.headers.get('retry-after')?.trim();
  if (!header || !/^\d{1,4}$/.test(header)) return null;
  const value = Number(header);
  return value <= 3600 ? value : null;
}

export interface EmailAttachment {
  filename: string;
  /** The file's bytes, base64 encoded. */
  content: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

export type SentEmail = EmailMessage;

/** Outbox of the test sender. Tests run in the Worker's isolate, so they can read it directly. */
export const sentEmails: SentEmail[] = [];

export const inMemoryEmailSender: EmailSender = {
  async send(message) {
    sentEmails.push(message);
  },
};

/** Local development: the message (including any link) goes to the log instead of a mailbox. */
export const loggingEmailSender: EmailSender = {
  async send({ to, subject, text }) {
    logger.info('email.dev_outbox', { to, subject, text });
  },
};

/**
 * Staging and production when no Resend key or sender address is configured. Never logs the body: reset links
 * are bearer credentials.
 */
export const unconfiguredEmailSender: EmailSender = {
  async send({ subject }) {
    logger.error('email.not_configured', { subject });
  },
};

const RESEND_TIMEOUT_MS = 10_000;
const RESEND_URL = 'https://api.resend.com/emails';

export interface ResendOptions {
  apiKey: string;
  from: string;
  /** Where replies go, for example a support inbox. */
  replyTo?: string;
  fetch?: typeof fetch;
}

/**
 * Sends through Resend. A failed response throws with the status only: the response body and
 * the message (which may hold a reset link) never reach logs or error messages.
 */
export function resendEmailSender(opts: ResendOptions): EmailSender {
  const doFetch = opts.fetch ?? fetch;
  const replyTo = opts.replyTo?.trim();
  return {
    async send({ to, subject, text, html, headers, attachments, idempotencyKey }) {
      const response = await doFetch(RESEND_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${opts.apiKey}`,
          'content-type': 'application/json',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey.slice(0, 256) } : {}),
        },
        body: JSON.stringify({
          from: opts.from,
          to: [to],
          subject,
          text,
          ...(html ? { html } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
          ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
          ...(attachments && attachments.length > 0
            ? { attachments: attachments.map(({ filename, content }) => ({ filename, content })) }
            : {}),
        }),
        signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new EmailSendError(response.status, retryAfterOf(response));
      }
    },
  };
}

/**
 * Whether mail from `sender` reaches the recipient's inbox. The logging sender (local development)
 * and the unconfigured one (no Resend key) do not: a link in such a message never reaches the
 * address's owner.
 */
export function reachesInbox(sender: EmailSender): boolean {
  return sender !== loggingEmailSender && sender !== unconfiguredEmailSender;
}

export function emailSenderFor(
  env: Pick<Env, 'APP_ENV' | 'RESEND_API_KEY' | 'EMAIL_FROM' | 'EMAIL_REPLY_TO'>,
): EmailSender {
  if (env.APP_ENV === 'test') return inMemoryEmailSender;
  if (env.RESEND_API_KEY && env.EMAIL_FROM) {
    return resendEmailSender({
      apiKey: env.RESEND_API_KEY,
      from: env.EMAIL_FROM,
      replyTo: env.EMAIL_REPLY_TO,
    });
  }
  if (env.APP_ENV === 'development') return loggingEmailSender;
  return unconfiguredEmailSender;
}
