import { z } from '@hono/zod-openapi';
import { CALL_GUARD_CODES } from '@knoqra/core';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

export const ERROR_CODES = [
  'unauthenticated',
  'no_active_org',
  'forbidden',
  'origin_not_allowed',
  'invalid_phone',
  'emergency_not_supported',
  'duplicate_contact',
  'not_found',
  'invalid_signature',
  'invalid_payload',
  'validation_error',
  'payload_too_large',
  'internal_error',
  'quota_exceeded',
  'ai_unavailable',
  'ai_busy',
  'otto_not_connected',
  'otto_upgrade_required',
  'invalid_api_key',
  'send_blocked',
  'not_textable',
  'send_paused',
  'template_required',
  'duplicate_template',
  'consent_reason_required',
  'not_configured',
  'voice_not_configured',
  'call_blocked',
  'needs_review',
  'call_in_progress',
  'spend_blocked',
  'price_changed',
  'invalid_state',
  'outcome_exists',
  'number_not_owned',
  'provider_auth',
  'provider_unavailable',
  'number_not_synced',
  'credential_changed',
  'rate_limited',
  'quote_invalid',
  'connector_conflict',
  'rate_unavailable',
  'license_required',
  'license_invalid',
  'invalid_password',
  // Account deletion with two-factor on: no code from the authenticator app or backup code was
  // given, or it is not right (routes/me.ts).
  'invalid_two_factor_code',
  'sole_owner_with_members',
  'admin_two_factor_required',
  'reauth_required',
  // Adding a passkey from a sign-in too old to finish it (auth/passkeys.ts, passkeyTooLate): sign
  // in again first. Answered before any password or code is checked.
  'session_not_fresh',
  // A message text search that ran past its time limit (routes/message-search.ts).
  'search_timeout',
  // Editions' team routes: every seat is taken; an invitation link is unknown, used, revoked,
  // expired or for another address; the caller's seat in the workspace is paused.
  'seats_full',
  'invite_invalid',
  'seat_lapsed',
  // An edition's call recording; the core alone never answers these.
  'recording_consent_required',
  'recording_unavailable',
  // An edition's outbound call guard (lib/outbound-call-guard.ts); the core alone never answers these.
  ...CALL_GUARD_CODES,
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** `{ data: T, error: null }`, the success shape of every `/api/v1/*` response. */
export function okEnvelope<T extends z.ZodType>(data: T) {
  return z.object({ data, error: z.null() });
}

/** `{ data: null, error: { code, message } }`, the failure shape of every `/api/v1/*` response. */
export const ErrorEnvelope = z
  .object({
    data: z.null(),
    error: z.object({ code: z.enum(ERROR_CODES), message: z.string() }),
  })
  .openapi('Error');

export function ok<T, S extends ContentfulStatusCode = 200>(c: Context, data: T, status?: S) {
  return c.json({ data, error: null }, (status ?? 200) as S);
}

export function fail<S extends ContentfulStatusCode>(
  c: Context,
  status: S,
  code: ErrorCode,
  message: string,
) {
  return c.json({ data: null, error: { code, message } }, status);
}

/** OpenAPI response entry for an error status. */
export function errorResponse(description: string) {
  return { description, content: { 'application/json': { schema: ErrorEnvelope } } };
}
