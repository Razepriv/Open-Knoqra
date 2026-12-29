import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { err, ok, type Result } from './result';

/** Normalizes free-form input to E.164, or returns `invalid_phone`. Never throws. */
export function normalizePhone(
  input: string,
  defaultCountry: 'US' = 'US',
): Result<string, 'invalid_phone'> {
  if (typeof input !== 'string') return err('invalid_phone');
  try {
    const parsed = parsePhoneNumberFromString(input, defaultCountry);
    if (!parsed?.isValid()) return err('invalid_phone');
    return ok(parsed.number);
  } catch {
    return err('invalid_phone');
  }
}

/** A short code: 3 to 8 digits (US short codes have 5 or 6). A leading `+` is dropped. */
const SHORT_CODE = /^\+?(\d{3,8})$/;
/**
 * An alphanumeric sender ID, such as `GOOGLE` or India's `VK-HDFCBK`: 2 to 16 letters, digits,
 * spaces and `- . _ &`, starting and ending with a letter or digit, with at least one letter.
 */
const ALPHANUMERIC_SENDER = /^[A-Za-z0-9][A-Za-z0-9 ._&-]{0,14}[A-Za-z0-9]$/;

/**
 * The sender of an inbound text that is not a phone number: a short code (`22395`) or an
 * alphanumeric sender ID (`GOOGLE`). Most one-time codes come from these. They can text in but can
 * never be texted or called back. Call this only after `normalizePhone` failed. Never throws.
 */
export function parseSenderId(input: string): Result<string, 'invalid_sender'> {
  if (typeof input !== 'string') return err('invalid_sender');
  const value = input.trim();
  const short = SHORT_CODE.exec(value);
  if (short?.[1]) return ok(short[1]);
  if (ALPHANUMERIC_SENDER.test(value) && /[A-Za-z]/.test(value)) return ok(value);
  return err('invalid_sender');
}

/**
 * Whether a contact's stored address is a short code or sender ID rather than a phone number.
 * Every phone number is stored in E.164, which always starts with `+`; a sender ID never does.
 */
export function isSenderId(stored: string): boolean {
  return stored.length > 0 && !stored.startsWith('+');
}
