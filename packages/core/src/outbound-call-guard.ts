/**
 * What an edition's outbound call guard may answer (apps/api `ApiExtension.outboundCallGuard`): the
 * reasons it refuses a call, and the reasons a caller may give to place one. The core guards
 * nothing itself; with no extension installed none of these ever appears.
 */
export const CALL_GUARD_CODES = [
  'outside_calling_window',
  'daily_call_cap',
  'us_call_confirmation_required',
] as const;
export type CallGuardCode = (typeof CALL_GUARD_CODES)[number];

/** Why a caller may place a call a guard asks about: the person asked, or it is a business line. */
export const CALL_ATTESTATIONS = ['recipient_requested', 'business_line'] as const;
export type CallAttestation = (typeof CALL_ATTESTATIONS)[number];
