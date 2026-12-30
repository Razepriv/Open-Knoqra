export type VoiceProvider = 'fake' | 'telnyx' | 'plivo';

export type VoiceErrorCode =
  | 'mic_denied'
  | 'mic_unavailable'
  | 'connect_failed'
  | 'dial_failed'
  | 'hangup_failed'
  /** Answer was pressed, but the server's record of the ringing call has not turned up yet. */
  | 'answer_not_ready';

export class VoiceError extends Error {
  readonly code: VoiceErrorCode;

  constructor(code: VoiceErrorCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = 'VoiceError';
    this.code = code;
  }
}

export interface VoiceCredential {
  provider: VoiceProvider;
  token: string;
  /**
   * Ask the provider to ring the workspace's phones for an incoming call while this browser is
   * signed in. The server says so (`ringPhones` in the voice token) only when every phone can answer.
   */
  ringPhones?: boolean | undefined;
}

export interface DialInput {
  callId: string;
  to: string;
  from: string;
  clientState: string;
}

export interface AnswerInput {
  callId: string;
  clientState: string;
}

/**
 * The live call's audio, for level meters: the microphone stream sent to the far side and the
 * stream heard from it. Either is null until the call's media is up, or when the client has none
 * (the fake client, or an SDK that does not expose it).
 */
export interface CallAudioStreams {
  local: MediaStream | null;
  remote: MediaStream | null;
}

export const NO_CALL_AUDIO: CallAudioStreams = { local: null, remote: null };

/** A call that is ringing on this browser's line: who it says it is from. */
export interface IncomingInvite {
  /** The caller's number, as the provider sent it (E.164 when it can be). */
  from: string;
  /** The caller's name when the provider sent one. */
  name: string | null;
}

/** One browser phone line. The server learns about call progress from provider events, not from here. */
export interface VoiceClient {
  connect(cred: VoiceCredential): Promise<void>;
  dial(input: DialInput): Promise<void>;
  answer(input: AnswerInput): Promise<void>;
  hangup(callId: string): Promise<void>;
  setMuted(muted: boolean): void;
  sendDigits(digits: string): void;
  disconnect(): void;
  /** The live call's audio streams; optional, and all null when there is no live call. */
  audioStreams?(): CallAudioStreams;
  /** True while a call is ringing on this line (the provider's invite arrived). Optional. */
  hasIncoming?(): boolean;
  /**
   * Answers the ringing call on the line. The session calls it only after the server's
   * `POST /calls/{id}/answer` (which holds the call's first minutes), with that record's id.
   * `callId` may be null only for a caller that names the record later with `attachCall`. Optional.
   */
  answerIncoming?(callId: string | null): Promise<void>;
  /** Names the live call's server record, once it is known after `answerIncoming(null)`. */
  attachCall?(callId: string): void;
  /** Rejects the ringing call. Optional. */
  declineIncoming?(): void;
}

/** The slice of `navigator.mediaDevices.getUserMedia` the clients use. */
export type GetUserMedia = (constraints: { audio: true }) => Promise<{
  getTracks(): { stop(): void }[];
}>;

const DENIED_ERRORS = new Set(['NotAllowedError', 'SecurityError', 'PermissionDeniedError']);

/** Maps a getUserMedia failure to a VoiceError. */
export function micError(error: unknown): VoiceError {
  const name = error instanceof Error ? error.name : '';
  return new VoiceError(DENIED_ERRORS.has(name) ? 'mic_denied' : 'mic_unavailable', {
    cause: error,
  });
}

/** Proves the microphone works, then releases it at once: the provider opens its own stream. */
export async function checkMicrophone(getUserMedia: GetUserMedia | undefined): Promise<void> {
  if (!getUserMedia) return;
  let stream: Awaited<ReturnType<GetUserMedia>>;
  try {
    stream = await getUserMedia({ audio: true });
  } catch (error) {
    throw micError(error);
  }
  for (const track of stream.getTracks()) track.stop();
}
