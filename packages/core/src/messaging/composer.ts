import { evaluateChannel, type PermissionStatus } from '../consent';
import { nanpDestination } from '../us-calling';
import type { MessagingChannel, RegistrationStatus } from './status';

export const WHATSAPP_WINDOW_MS = 86_400_000;

export type ComposerMode = 'free' | 'template_only' | 'paused' | 'blocked';
export type ComposerReason =
  | 'ok'
  | 'consent_required'
  | 'revoked'
  | 'opted_out'
  | 'do_not_contact'
  | 'no_sender'
  | 'registration_pending'
  | 'registration_rejected'
  | 'live_disabled'
  | 'window_closed'
  /** The contact is a short code or sender ID: it texts in, but nothing can be sent to it. */
  | 'sender_id';

export interface ComposerState {
  mode: ComposerMode;
  reason: ComposerReason;
  windowExpiresAt: Date | null;
}

type BlockedReason = 'consent_required' | 'revoked' | 'opted_out' | 'do_not_contact';

/** An E.164 number outside the +1 zone: a country code that never starts with 0 or 1. */
const OUTSIDE_NANP_E164 = /^\+[2-9]\d{6,14}$/;

/**
 * Whether US texting registration (10DLC) governs an SMS to this number. Only US numbers need it:
 * Canada and the other +1 countries do not, nor does any number outside the +1 zone. A number that
 * cannot be placed (none, or a +1 number nobody can read) is held to the US rules.
 */
export function needsUsTextingRegistration(recipientE164: string | null | undefined): boolean {
  if (!recipientE164) return true;
  const destination = nanpDestination(recipientE164);
  if (destination.kind === 'us') return true;
  if (destination.kind === 'other_country') return false;
  return !OUTSIDE_NANP_E164.test(recipientE164);
}

/**
 * Why the sender's registration holds back this message, or null. WhatsApp always needs Meta's
 * approval. An SMS needs US texting registration only to a US number (`needsUsTextingRegistration`),
 * unless `usRegistrationOnly` is false: then every SMS needs it (a workspace that sends from a
 * provider account it shares, which is not priced for texts abroad).
 */
export function registrationHold(input: {
  channel: MessagingChannel;
  registrationStatus: RegistrationStatus;
  recipientE164?: string | null;
  usRegistrationOnly?: boolean;
}): 'registration_rejected' | 'registration_pending' | null {
  const applies =
    registrationCoversEveryRecipient(input) || needsUsTextingRegistration(input.recipientE164);
  if (!applies) return null;
  if (input.registrationStatus === 'rejected') return 'registration_rejected';
  if (input.registrationStatus !== 'approved') return 'registration_pending';
  return null;
}

/**
 * Whether the sender's registration governs every message, whoever it goes to: always on WhatsApp,
 * and on SMS only where the workspace may never register (`usRegistrationOnly` false).
 */
function registrationCoversEveryRecipient(input: {
  channel: MessagingChannel;
  usRegistrationOnly?: boolean;
}): boolean {
  return input.channel !== 'sms' || input.usRegistrationOnly === false;
}

/** Why a sender can send nothing at all right now (`senderHold`). */
export const SENDER_HOLD_REASONS = [
  'registration_pending',
  'registration_rejected',
  'live_disabled',
] as const;
export type SenderHoldReason = (typeof SENDER_HOLD_REASONS)[number];

/**
 * Why `composerState` pauses every conversation on this sender, whatever the recipient's number,
 * or null when some message can go out (for example an SMS to Canada while US registration is
 * pending). The same checks in the same order as `composerState`, for a recipient US registration
 * does not govern: what holds that recipient back holds back everyone. Consent and the WhatsApp
 * window are per conversation, so they are not part of it.
 */
export function senderHold(input: {
  channel: MessagingChannel;
  registrationStatus: RegistrationStatus;
  liveEnabled: boolean;
  usRegistrationOnly?: boolean;
}): SenderHoldReason | null {
  const held = registrationCoversEveryRecipient(input)
    ? registrationHold({ ...input, recipientE164: null })
    : null;
  if (held) return held;
  return input.liveEnabled ? null : 'live_disabled';
}

/** Decides what the composer may do for a conversation. The first matching rule wins. */
export function composerState(input: {
  channel: MessagingChannel;
  consent: PermissionStatus | undefined;
  sender: { registrationStatus: RegistrationStatus; liveEnabled: boolean } | null;
  lastInboundAt: Date | null;
  now: Date;
  /** The contact is a short code or sender ID (`isSenderId`), which no message can reach. */
  receiveOnly?: boolean;
  /**
   * The contact's number. US texting registration holds back an SMS only to a US number
   * (`needsUsTextingRegistration`); left out, it holds back every SMS. WhatsApp always needs
   * Meta's approval.
   */
  recipientE164?: string | null;
  /** False: every SMS needs the registration, whatever the country (`registrationHold`). */
  usRegistrationOnly?: boolean;
}): ComposerState {
  const { channel, consent, sender, lastInboundAt, now } = input;
  const windowExpiresAt =
    channel === 'whatsapp' && lastInboundAt
      ? new Date(lastInboundAt.getTime() + WHATSAPP_WINDOW_MS)
      : null;
  const state = (mode: ComposerMode, reason: ComposerReason): ComposerState => ({
    mode,
    reason,
    windowExpiresAt,
  });

  // Before consent: no consent record can make a short code or sender ID textable.
  if (input.receiveOnly === true) return state('blocked', 'sender_id');
  const decision = evaluateChannel(channel, consent);
  if (decision.outcome === 'blocked') return state('blocked', decision.reason as BlockedReason);
  if (sender === null) return state('paused', 'no_sender');
  const held = registrationHold({
    channel,
    registrationStatus: sender.registrationStatus,
    recipientE164: input.recipientE164,
    ...(input.usRegistrationOnly === undefined
      ? {}
      : { usRegistrationOnly: input.usRegistrationOnly }),
  });
  if (held) return state('paused', held);
  if (!sender.liveEnabled) return state('paused', 'live_disabled');
  if (channel === 'whatsapp' && (windowExpiresAt === null || now >= windowExpiresAt)) {
    return state('template_only', 'window_closed');
  }
  return state('free', 'ok');
}
