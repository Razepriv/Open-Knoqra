import { type CallSignal, HANGUP_CAUSES, type HangupCause } from '@knoqra/core';
import { z } from 'zod';
import type { NormalizedCallEvent, NormalizedEvent } from '../events';
import { base64ToUtf8 } from './base64';

export const TELNYX_PROVIDER = 'telnyx';

/** Telnyx event types this adapter models. Everything else is ignored. */
export const MODELED_EVENT_TYPES = [
  'call.initiated',
  'call.answered',
  'call.hangup',
  'call.machine.detection.ended',
] as const;

export const envelopeSchema = z.object({
  data: z.object({
    id: z.string().min(1),
    event_type: z.string().min(1),
    occurred_at: z.iso.datetime({ offset: true }),
    payload: z.record(z.string(), z.unknown()),
  }),
});

/**
 * Telnyx sends `null` for a field it has no value for: an inbound call carries
 * `"client_state": null` (only calls we place set it), and other fields can be null too. Treat
 * null exactly like a missing field, or every inbound call event is refused as invalid.
 */
const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((value) => value ?? undefined);

const payloadSchema = z.object({
  call_control_id: z.string().min(1),
  client_state: optional(z.string()),
  direction: optional(z.enum(['incoming', 'outgoing'])),
  // A blank caller id is no caller id: read like a missing one, so the call guard still sees an
  // outgoing call that shows none (and 911 dialed that way), instead of the whole event failing.
  from: z
    .string()
    .nullish()
    .transform((value) => (value == null || value.trim() === '' ? undefined : value)),
  to: optional(z.string().min(1)),
  hangup_cause: optional(z.string()),
  start_time: optional(z.iso.datetime({ offset: true })),
  end_time: optional(z.iso.datetime({ offset: true })),
});

export type TelnyxPayload = z.infer<typeof payloadSchema>;

export const parseCallPayload = (payload: unknown): TelnyxPayload | null => {
  const parsed = payloadSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
};

const CAUSE_MAP: Record<string, HangupCause> = {
  normal_clearing: 'normal',
  user_busy: 'busy',
  timeout: 'no_answer',
  no_answer: 'no_answer',
  call_rejected: 'rejected',
  originator_cancel: 'canceled',
};

export const mapHangupCause = (cause: string | undefined): HangupCause => {
  const mapped = cause === undefined ? undefined : CAUSE_MAP[cause];
  return mapped !== undefined && HANGUP_CAUSES.includes(mapped) ? mapped : 'failed';
};

const signalFor = (
  eventType: string,
  direction: 'inbound' | 'outbound',
  cause: HangupCause,
): CallSignal | null => {
  switch (eventType) {
    case 'call.initiated':
      return { type: direction === 'outbound' ? 'dialing' : 'ringing' };
    case 'call.answered':
      return { type: 'answered' };
    case 'call.hangup':
      return { type: 'hangup', cause };
    default:
      return null;
  }
};

/**
 * `body` is the stored parsed webhook JSON. Returns null when there is nothing to apply.
 *
 * `billableSeconds` is always null: this normalizer is stateless and cannot know whether the call
 * was answered, and Telnyx's `start_time` is when the call started, not when it was answered. The
 * API's call handler bills from its own answered_at to ended_at.
 *
 * A `call.hangup` missing from/to still normalizes (empty string for the missing party) so the
 * terminal signal is never lost. Other event types need the dialed party (`to`, which routes a new
 * inbound call to the number's owner) and return null without it. A missing, blank or withheld
 * caller id (`from`) never drops an event: it reads as an empty string, so a call with no caller
 * id still reaches the Desk and the app (which show "No caller ID").
 * A missing direction defaults to 'outbound'; the handler ignores direction on hangup for
 * existing calls, and the queue's last try reads a hangup that names none as possibly an inbound
 * caller's own leg (queue/consumer.ts).
 */
export function normalizeTelnyx(body: unknown): NormalizedEvent | null {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) return null;
  const { event_type: eventType, occurred_at: occurredAt } = envelope.data.data;
  const p = parseCallPayload(envelope.data.data.payload);
  if (p === null) return null;
  const isHangup = eventType === 'call.hangup';
  if (!isHangup && p.to === undefined) return null;
  const direction = p.direction === 'incoming' ? 'inbound' : 'outbound';
  const cause = mapHangupCause(p.hangup_cause);
  const signal = signalFor(eventType, direction, cause);
  if (signal === null) return null;
  return {
    kind: 'call',
    provider: TELNYX_PROVIDER,
    providerCallId: p.call_control_id,
    clientState: p.client_state === undefined ? null : base64ToUtf8(p.client_state),
    signal,
    direction,
    from: p.from ?? '',
    to: p.to ?? '',
    occurredAt,
    billableSeconds: null,
    // Telnyx's call events never carry a message: a voicemail is a recording an edition made on
    // the caller's leg, read from its `call.recording.saved` (telnyxRecordingSaved, voicemailOf).
    voicemail: null,
    orgHint: null,
  };
}

/** Telnyx's event when a recording's file is ready. */
export const TELNYX_RECORDING_SAVED = 'call.recording.saved';

const recordingUrlsSchema = z
  .object({ mp3: z.string().nullish(), wav: z.string().nullish() })
  .partial()
  .nullish();

const recordingSavedSchema = z.object({
  call_control_id: z.string().min(1).max(256),
  client_state: optional(z.string()),
  call_leg_id: optional(z.string().max(256)),
  call_session_id: optional(z.string().max(256)),
  recording_id: optional(z.string().max(256)),
  recording_started_at: optional(z.iso.datetime({ offset: true })),
  recording_ended_at: optional(z.iso.datetime({ offset: true })),
  recording_urls: recordingUrlsSchema,
  public_recording_urls: recordingUrlsSchema,
});

/** A `call.recording.saved`, as Telnyx reported it. */
export interface TelnyxRecordingSaved {
  /** Telnyx's id for this event (the same on every delivery of it). */
  eventId: string;
  occurredAt: string;
  callControlId: string;
  /** Decoded; null when the leg carries none (or an undecodable one). */
  clientState: string | null;
  /** The connection or Voice API application the leg is on, when reported. */
  connectionId: string | null;
  recordingId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** The file's short-lived links: the private ones first, then the public ones. */
  urls: { mp3: string | null; wav: string | null }[];
}

/** A `call.recording.saved` event, or null for any other event or an unreadable one. */
export function telnyxRecordingSaved(body: unknown): TelnyxRecordingSaved | null {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success || envelope.data.data.event_type !== TELNYX_RECORDING_SAVED) return null;
  const { payload } = envelope.data.data;
  const parsed = recordingSavedSchema.safeParse(payload);
  if (!parsed.success) return null;
  const p = parsed.data;
  const urls = [p.recording_urls, p.public_recording_urls].map((set) => ({
    mp3: set?.mp3 || null,
    wav: set?.wav || null,
  }));
  return {
    eventId: envelope.data.data.id,
    occurredAt: envelope.data.data.occurred_at,
    callControlId: p.call_control_id,
    clientState: p.client_state === undefined ? null : base64ToUtf8(p.client_state),
    connectionId: connectionIdOf(payload),
    recordingId: p.recording_id ?? null,
    startedAt: p.recording_started_at ?? null,
    endedAt: p.recording_ended_at ?? null,
    urls,
  };
}

/**
 * The voicemail a saved recording holds, as `NormalizedCallEvent.voicemail`: its length in whole
 * seconds (0 when Telnyx did not say when it started and ended) and no transcript (Telnyx sends
 * none with the file).
 */
export function voicemailOf(
  saved: Pick<TelnyxRecordingSaved, 'startedAt' | 'endedAt'>,
  recordingKey: string | null,
): NonNullable<NormalizedCallEvent['voicemail']> {
  const started = saved.startedAt === null ? Number.NaN : Date.parse(saved.startedAt);
  const ended = saved.endedAt === null ? Number.NaN : Date.parse(saved.endedAt);
  const seconds = ended >= started ? Math.round((ended - started) / 1000) : 0;
  return {
    durationSeconds: Number.isFinite(seconds) ? seconds : 0,
    transcript: null,
    recordingKey,
  };
}

/** An outbound call Telnyx has just started, as the call guard needs it. */
export interface TelnyxOutboundStart {
  callControlId: string;
  /** The destination as Telnyx reports it: E.164, digits, or a SIP URI for a WebRTC call. */
  to: string;
  from: string | null;
  /** Decoded; null when the call carries none (or an undecodable one). */
  clientState: string | null;
  /** The Telnyx connection that placed the call, when reported. */
  connectionId: string | null;
  occurredAt: string;
}

/**
 * The connection (or Voice API application) a call event names, read on its own so an unexpected
 * shape never makes the rest of the event unreadable.
 */
function connectionIdOf(payload: Record<string, unknown>): string | null {
  const connectionId = payload.connection_id;
  if (typeof connectionId === 'string' && connectionId !== '') return connectionId;
  // A JSON number past 2^53 has lost digits (Telnyx's ids are 19 digits long): unknown.
  return typeof connectionId === 'number' && Number.isSafeInteger(connectionId)
    ? String(connectionId)
    : null;
}

/**
 * A `call.initiated` that Telnyx explicitly reports as outgoing, or null for anything else.
 * Unlike `normalizeTelnyx`, a missing direction is never taken as outbound: the call guard hangs
 * these calls up and must never touch an inbound call.
 */
export function telnyxOutboundStart(body: unknown): TelnyxOutboundStart | null {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success || envelope.data.data.event_type !== 'call.initiated') return null;
  const { payload } = envelope.data.data;
  const p = parseCallPayload(payload);
  if (p === null || p.direction !== 'outgoing' || p.to === undefined) return null;
  return {
    callControlId: p.call_control_id,
    to: p.to,
    from: p.from ?? null,
    clientState: p.client_state === undefined ? null : base64ToUtf8(p.client_state),
    connectionId: connectionIdOf(payload),
    occurredAt: envelope.data.data.occurred_at,
  };
}

/** One event of one Telnyx call leg (any `call.*` event), as Telnyx reported it. */
export interface TelnyxCallLeg {
  eventType: string;
  callControlId: string;
  /** Null when the event does not say (Telnyx leaves it out of some events). */
  direction: 'incoming' | 'outgoing' | null;
  from: string | null;
  to: string | null;
  /** Decoded; null when the leg carries none (or an undecodable one). */
  clientState: string | null;
  /** The connection or Voice API application the leg is on, when reported. */
  connectionId: string | null;
}

/** The leg a `call.*` event is about, or null for any other event or an unreadable one. */
export function telnyxCallLeg(body: unknown): TelnyxCallLeg | null {
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success || !envelope.data.data.event_type.startsWith('call.')) return null;
  const { payload } = envelope.data.data;
  const p = parseCallPayload(payload);
  if (p === null) return null;
  return {
    eventType: envelope.data.data.event_type,
    callControlId: p.call_control_id,
    direction: p.direction ?? null,
    from: p.from ?? null,
    to: p.to ?? null,
    clientState: p.client_state === undefined ? null : base64ToUtf8(p.client_state),
    connectionId: connectionIdOf(payload),
  };
}
