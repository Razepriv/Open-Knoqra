import { z } from '@hono/zod-openapi';

export const SAFE_TEXT_MESSAGE = 'Text contains invalid characters';

// NUL and the other C0 control characters, except tab, line feed and carriage return.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const UNSAFE_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

/** False when `value` holds NUL or another C0 control character (tab, LF and CR are allowed). */
export function isSafeText(value: string): boolean {
  return !UNSAFE_TEXT.test(value);
}

export interface SafeTextOptions {
  min?: number;
  max?: number;
  /** Trim surrounding whitespace before the length checks. Default true. */
  trim?: boolean;
}

/**
 * A `z.string()` for any user-supplied free text. Rejects NUL (which Postgres text cannot hold,
 * a 500 otherwise) and other control characters, answering 400 `validation_error`.
 * Every free-text input in the API must use this: contact fields, timeline notes, consent
 * evidence, import rows, preferences.
 */
export function safeText(options: SafeTextOptions = {}) {
  let schema = options.trim === false ? z.string() : z.string().trim();
  if (options.min !== undefined) schema = schema.min(options.min);
  if (options.max !== undefined) schema = schema.max(options.max);
  return schema.refine(isSafeText, SAFE_TEXT_MESSAGE);
}

/**
 * A line feed or carriage return, or a character some mail apps also show as a new line (next line
 * U+0085, line separator U+2028, paragraph separator U+2029): text that must stay on one line
 * refuses them.
 */
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/;

/**
 * A person's display name: one line of 1 to 120 characters. Sign-up (auth/auth.ts) and
 * `PATCH /api/v1/me` share it. One line, because the name shows up in mail subjects, headings and
 * the plain-text rows of an email, where a line break would start a line of its own.
 */
export const DisplayName = safeText({ min: 1, max: 120 }).refine(
  (value) => !LINE_BREAK.test(value),
  'Name must be one line',
);
