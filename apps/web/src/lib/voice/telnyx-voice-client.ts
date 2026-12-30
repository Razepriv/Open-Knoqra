import { RINGBACK_URL, RINGTONE_URL } from '../call-sounds';
import {
  type AnswerInput,
  type CallAudioStreams,
  checkMicrophone,
  type DialInput,
  type GetUserMedia,
  type IncomingInvite,
  NO_CALL_AUDIO,
  type VoiceClient,
  type VoiceCredential,
  VoiceError,
} from './voice-client';

/**
 * The sessionStorage keys @telnyx/webrtc 2.28 keeps to resume its session and calls after a
 * reload. Its own unload handler clears the session keys when it hangs up, so the next page logs
 * in fresh; the active-calls marker is what it saves when it does not hang up.
 */
const SDK_RESUME_KEYS = [
  'telnyx-voice-sdk-id',
  'telnyx-voice-sdk-id-canary-rtc-server',
  'telnyx-voice-sdk-session-id',
  'telnyx-voice-sdk-session-id-stored-at',
  'telnyx-voice-sdk-active-calls',
];

function forgetSdkSession(): void {
  try {
    for (const key of SDK_RESUME_KEYS) sessionStorage.removeItem(key);
  } catch {
    // Storage is blocked, so the SDK could not save anything there either.
  }
}

/** The slice of a Telnyx call this client uses. */
export interface TelnyxCallLike {
  answer(options?: { remoteElement?: HTMLMediaElement }): void;
  hangup(): void;
  muteAudio(): void;
  unmuteAudio(): void;
  dtmf(digits: string): void;
  /** Stops the ringback the SDK plays while an outbound call rings. */
  stopRingback?(): void;
  /** The ring the SDK plays while an inbound call rings: starts it again, or stops it. */
  playRingtone?(): void;
  stopRingtone?(): void;
  /** The caller's details on an inbound call. */
  options?: { remoteCallerNumber?: string; remoteCallerName?: string } | undefined;
  /** The microphone stream the SDK sends, once the call's media is up. */
  localStream?: MediaStream | null | undefined;
  /** The far side's stream, once the call's media is up. */
  remoteStream?: MediaStream | null | undefined;
}

/**
 * A hidden media element that plays one call's remote audio. The SDK plays nothing unless it is
 * given one, and its docs ask for one element per call so two calls never share a stream.
 */
export interface RemoteAudio {
  element: HTMLMediaElement;
  /** Detaches the stream and removes the element. */
  release(): void;
}

export type CreateRemoteAudio = () => RemoteAudio | null;

/** A hidden `<audio autoplay playsinline>` on the page; null outside a browser. */
const defaultCreateRemoteAudio: CreateRemoteAudio = () => {
  if (typeof document === 'undefined') return null;
  const element = document.createElement('audio');
  element.autoplay = true;
  element.setAttribute('playsinline', '');
  element.hidden = true;
  element.dataset.callAudio = '';
  document.body.appendChild(element);
  return {
    element,
    release: () => {
      element.pause();
      element.srcObject = null;
      element.remove();
    },
  };
};

/** The slice of `TelnyxRTC` this client uses, typed locally so tests can inject a stub. */
export interface TelnyxClientLike {
  /** Every call the SDK holds, by its id. */
  calls?: Record<string, TelnyxCallLike | undefined>;
  on(event: string, handler: (payload?: unknown) => void): unknown;
  off(event: string, handler?: (payload?: unknown) => void): unknown;
  connect(): unknown;
  disconnect(): void;
  newCall(options: {
    destinationNumber: string;
    callerNumber: string;
    clientState: string;
    remoteElement?: HTMLMediaElement;
  }): TelnyxCallLike;
}

export type TelnyxClientCtor = new (options: {
  login_token: string;
  hangupOnBeforeUnload: boolean;
  ringtoneFile: string;
  ringbackFile: string;
  pushWhenActive: boolean;
}) => TelnyxClientLike;

export interface TelnyxVoiceClientOptions {
  /** Loads the SDK. The default is a dynamic import, so the SDK stays out of the main chunk. */
  loadSdk?: (() => Promise<{ TelnyxRTC: TelnyxClientCtor }>) | undefined;
  getUserMedia?: GetUserMedia | undefined;
  connectTimeoutMs?: number | undefined;
  /** Told about SDK errors after the connection is up (socket drops and the like). */
  onError?: ((error: VoiceError) => void) | undefined;
  /**
   * Told when the SDK has given up on the connection (its reconnect tries ran out, or its login was
   * refused): this client will never ring or dial again, and only a new one can.
   */
  onLineLost?: (() => void) | undefined;
  /** Makes the element a call's remote audio plays through. The default adds a hidden `<audio>`. */
  createRemoteAudio?: CreateRemoteAudio | undefined;
  /**
   * Told the moment the live call's leg ends here: our own hangup, or the SDK reporting the far
   * end hung up. The server's state follows through the provider event a few seconds later.
   */
  onCallEnded?: ((callId: string) => void) | undefined;
  /**
   * Told the moment a call starts ringing on this line: the provider's invite, which arrives before
   * the server has a record of the call. The SDK rings (`ringtoneFile`) by itself.
   */
  onIncoming?: ((invite: IncomingInvite) => void) | undefined;
  /** Told when a call that was ringing here is gone without being answered here. */
  onIncomingEnded?: (() => void) | undefined;
  /** The sound an incoming call rings with. The default is the Desk's own tone. */
  ringtoneFile?: string | undefined;
  /** The sound a caller hears until the call is answered. The default is the Desk's own tone. */
  ringbackFile?: string | undefined;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

const defaultLoadSdk = async (): Promise<{ TelnyxRTC: TelnyxClientCtor }> =>
  (await import('@telnyx/webrtc')) as unknown as { TelnyxRTC: TelnyxClientCtor };

interface Notification {
  type?: string;
  call?:
    | (TelnyxCallLike & { state?: string; direction?: string; remoteStream?: MediaStream })
    | undefined;
}

const CALL_ENDED_STATES = new Set(['hangup', 'destroy']);
const SDK_ERROR_EVENTS = ['telnyx.error', 'telnyx.socket.error'] as const;

/**
 * The SDK errors after which it does not come back by itself (its TELNYX_ERROR_CODES):
 * RECONNECTION_EXHAUSTED, GATEWAY_FAILED, LOGIN_FAILED, INVALID_CREDENTIALS and
 * AUTHENTICATION_REQUIRED. A plain socket drop (45002) is not one: the SDK reconnects.
 */
const LINE_LOST_CODES = new Set([45003, 45004, 46001, 46002, 46003]);

function isLineLost(payload: unknown): boolean {
  const code = (payload as { error?: { code?: unknown } } | undefined)?.error?.code;
  return typeof code === 'number' && LINE_LOST_CODES.has(code);
}

export class TelnyxVoiceClient implements VoiceClient {
  private client: TelnyxClientLike | null = null;
  private current: TelnyxCallLike | null = null;
  private currentId: string | null = null;
  private ringing: TelnyxCallLike | null = null;
  /** The live call's remote audio element, removed when the call ends. */
  private audio: RemoteAudio | null = null;

  constructor(private readonly options: TelnyxVoiceClientOptions = {}) {}

  private createAudio(): RemoteAudio | null {
    return (this.options.createRemoteAudio ?? defaultCreateRemoteAudio)();
  }

  /** Makes `audio` the live call's element, removing any previous one. */
  private setAudio(audio: RemoteAudio | null): void {
    if (this.audio && this.audio !== audio) this.audio.release();
    this.audio = audio;
  }

  async connect(cred: VoiceCredential): Promise<void> {
    if (cred.provider !== 'telnyx') throw new VoiceError('connect_failed');
    this.disconnect();
    let client: TelnyxClientLike | null = null;
    try {
      const { TelnyxRTC } = await (this.options.loadSdk ?? defaultLoadSdk)();
      // The SDK would hang up on beforeunload, before the browser asks whether to leave (see
      // lib/call-in-progress). A page that really goes away hangs up on pagehide instead.
      client = new TelnyxRTC({
        login_token: cred.token,
        hangupOnBeforeUnload: false,
        ringtoneFile: this.options.ringtoneFile ?? RINGTONE_URL,
        ringbackFile: this.options.ringbackFile ?? RINGBACK_URL,
        // Without it Telnyx pushes a call to no phone while this browser is signed in.
        pushWhenActive: cred.ringPhones === true,
      });
      client.on('telnyx.notification', (payload) => this.onNotification(payload));
      await this.waitReady(client);
      this.client = client;
      if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
    } catch (error) {
      if (client) dispose(client);
      throw error instanceof VoiceError
        ? error
        : new VoiceError('connect_failed', { cause: error });
    }
  }

  async dial(input: DialInput): Promise<void> {
    const client = this.client;
    if (!client) throw new VoiceError('dial_failed');
    await checkMicrophone(this.options.getUserMedia);
    const audio = this.createAudio();
    try {
      this.current = client.newCall({
        destinationNumber: input.to,
        callerNumber: input.from,
        clientState: btoa(input.clientState),
        ...(audio ? { remoteElement: audio.element } : {}),
      });
      this.currentId = input.callId;
      this.setAudio(audio);
    } catch (error) {
      audio?.release();
      throw new VoiceError('dial_failed', { cause: error });
    }
  }

  async answer(input: AnswerInput): Promise<void> {
    await this.answerIncoming(input.callId);
  }

  hasIncoming(): boolean {
    return this.ringing !== null;
  }

  /** Answers the ringing call now; `callId` may be null until the server's record is known. */
  async answerIncoming(callId: string | null): Promise<void> {
    const call = this.ringing;
    if (!call) throw new VoiceError('dial_failed');
    await checkMicrophone(this.options.getUserMedia);
    const audio = this.createAudio();
    try {
      call.answer(audio ? { remoteElement: audio.element } : undefined);
    } catch (error) {
      audio?.release();
      throw new VoiceError('dial_failed', { cause: error });
    }
    this.current = call;
    this.currentId = callId;
    this.ringing = null;
    this.setAudio(audio);
  }

  attachCall(callId: string): void {
    if (this.current && this.currentId === null) this.currentId = callId;
  }

  declineIncoming(): void {
    const call = this.ringing;
    this.ringing = null;
    call?.hangup();
  }

  /** The live call is over: a call that waited in silence behind it rings aloud now. */
  private ringWaiting(): void {
    this.ringing?.playRingtone?.();
  }

  /** Hangs up the call with this id; a call that is not the live one is left alone. */
  async hangup(callId: string): Promise<void> {
    // A call answered before its server record was known (`attachCall`) takes the first id.
    if (!this.current || (this.currentId !== null && this.currentId !== callId)) return;
    const call = this.current;
    this.current = null;
    this.currentId = null;
    this.setAudio(null);
    call.hangup();
    this.ringWaiting();
    this.options.onCallEnded?.(callId);
  }

  setMuted(muted: boolean): void {
    if (muted) this.current?.muteAudio();
    else this.current?.unmuteAudio();
  }

  sendDigits(digits: string): void {
    this.current?.dtmf(digits);
  }

  audioStreams(): CallAudioStreams {
    const call = this.current;
    if (!call) return NO_CALL_AUDIO;
    const remote = call.remoteStream ?? this.audio?.element.srcObject ?? null;
    return { local: call.localStream ?? null, remote: isMediaStream(remote) ? remote : null };
  }

  /**
   * The page is going away (the user chose to leave, or it unloads with no prompt): do what the
   * SDK's own unload handler does when it hangs up. Forget the session it would resume, and hang up
   * every call this client holds, so none is left on the line.
   */
  private readonly onPageHide = (): void => {
    const client = this.client;
    if (!client) return;
    forgetSdkSession();
    for (const call of Object.values(client.calls ?? {})) call?.hangup();
  };

  disconnect(): void {
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide);
    if (this.client) dispose(this.client);
    this.client = null;
    this.current = null;
    this.currentId = null;
    this.ringing = null;
    this.setAudio(null);
  }

  private onNotification(payload: unknown): void {
    const note = payload as Notification | undefined;
    const call = note?.call;
    if (note?.type !== 'callUpdate' || !call) return;
    if (call.direction === 'inbound' && call.state === 'ringing' && this.ringing !== call) {
      this.ringing = call;
      // The SDK has just started its ringtone: never over a conversation. The Desk shows it.
      if (this.current) call.stopRingtone?.();
      this.options.onIncoming?.({
        from: call.options?.remoteCallerNumber ?? '',
        name: call.options?.remoteCallerName || null,
      });
    }
    // The far side is sending its own ringing sound as early media: the SDK keeps playing its
    // ringback over it until the call is answered, so stop ours as soon as the early media starts.
    if (call.state === 'early') call.stopRingback?.();
    // Belt and braces: the SDK attaches the remote stream to remoteElement itself. If the call is
    // live and the element still has nothing, attach it here so the other side is heard.
    if (call.state === 'active' && this.current === call && this.audio && call.remoteStream) {
      const element = this.audio.element;
      if (!element.srcObject) {
        element.srcObject = call.remoteStream;
        void element.play?.()?.catch(() => {});
      }
    }
    if (call.state !== undefined && CALL_ENDED_STATES.has(call.state)) {
      if (this.current === call) {
        const endedId = this.currentId;
        this.current = null;
        this.currentId = null;
        this.setAudio(null);
        this.ringWaiting();
        if (endedId) this.options.onCallEnded?.(endedId);
      }
      if (this.ringing === call) {
        this.ringing = null;
        this.options.onIncomingEnded?.();
      }
    }
  }

  private waitReady(client: TelnyxClientLike): Promise<void> {
    const timeoutMs = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => settle(new VoiceError('connect_failed')), timeoutMs);
      const settle = (error?: VoiceError) => {
        settled = true;
        clearTimeout(timer);
        client.off('telnyx.ready');
        if (error) reject(error);
        else resolve();
      };
      client.on('telnyx.ready', () => {
        if (!settled) settle();
      });
      // These stay registered after ready: later SDK errors go to `onError`.
      for (const event of SDK_ERROR_EVENTS) {
        client.on(event, (payload) => {
          const error = new VoiceError('connect_failed');
          if (!settled) settle(error);
          else if (isLineLost(payload) && this.options.onLineLost) this.options.onLineLost();
          else this.options.onError?.(error);
        });
      }
      client.connect();
    });
  }
}

/** Drops every listener this client added, then disconnects the SDK instance. */
function dispose(client: TelnyxClientLike): void {
  for (const event of ['telnyx.notification', 'telnyx.ready', ...SDK_ERROR_EVENTS]) {
    client.off(event);
  }
  client.disconnect();
}

/** A MediaStream, checked without assuming the global exists (tests and old browsers). */
function isMediaStream(value: unknown): value is MediaStream {
  return typeof MediaStream !== 'undefined' && value instanceof MediaStream;
}
