import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { ApiError, api, isUnauthorized, NetworkError, throwIfFailed } from '../../lib/api';
import { setCallInProgress, setCallRinging } from '../../lib/call-in-progress';
import {
  activeCallKey,
  type Call,
  type CallAttestation,
  callErrorMessage,
  callKey,
  fetchRingingCalls,
  inviteMatchesCall,
  isGuardRefusal,
  pickRingingCall,
  preflightRoot,
  useActiveCall,
  useAnswerCall,
  useCall,
  useCancelCall,
  useStartCall,
} from '../../lib/calls';
import { isLiveState } from '../../lib/dial';
import { hangupCall, isPreConnect } from '../../lib/hangup';
import type { RealtimeStatus } from '../../lib/realtime';
import {
  type CallAudioStreams,
  checkMicrophone,
  createVoiceClient,
  type GetUserMedia,
  type IncomingInvite,
  NO_CALL_AUDIO,
  type VoiceClient,
  VoiceError,
  type VoiceProvider,
} from '../../lib/voice';
import { onVoiceDisconnected, useVoiceStatus, voiceStatusKey } from '../../lib/voice-connection';
import { isVoiceLineHeld, onVoiceLineHold } from '../../lib/voice-events';
import { warn } from '../../lib/warn';

/** The call that failed to start could not be canceled, so it is still held on the server. */
export class ReleaseFailedError extends Error {
  readonly code = 'release_failed';

  constructor(options?: { cause?: unknown }) {
    super('release_failed', options);
    this.name = 'ReleaseFailedError';
  }
}

export type CallSessionError = VoiceError | ApiError | NetworkError | ReleaseFailedError;

const RELEASE_FAILED_COPY = "We couldn't release that call. Hang up to try again.";

/** Copy for a session error: our own line for a failed release, else the shared call copy. */
export function sessionErrorCopy(error: CallSessionError): string {
  return error instanceof ReleaseFailedError ? RELEASE_FAILED_COPY : callErrorMessage(error);
}

export interface DialInput {
  to?: string;
  contactId?: string;
  reviewConfirmed: boolean;
  /** The caller's reason for a US call without call consent, when the dial check asked for one. */
  attestation?: CallAttestation;
  /** The power dialer item this call is for: the server binds the call to it. */
  dialItemId?: string;
}

/**
 * A call ringing for this desk, for the incoming dialog. It opens as soon as the phone line's own
 * invite arrives, before the server has a record of the call: `callId` is null until it does. With
 * no record yet it can still be answered (the answer finds the record first) or declined.
 */
export interface IncomingRing {
  /** The server's id for the call, once its record exists. */
  callId: string | null;
  /** The caller's number. */
  fromE164: string;
  /** The caller's name from the provider, when it sent one and the server has no contact yet. */
  callerName: string | null;
  /** The contact the server matched, once its record exists. */
  contact: Call['contact'] | null;
  /** The phone line's invite behind it, if any: each new call is a new object, same number or not. */
  invite?: IncomingInvite | null;
}

/**
 * Whether this browser's phone line is up. `signed_out` (a 401) needs a sign-in. `refused` is the
 * server saying no for another reason (a paused seat, no voice provider): signing in again would not
 * help, and its own message says why. `unavailable` (network, server, connect) keeps retrying.
 */
export type LineStatus =
  | { status: 'connecting' }
  | { status: 'ready' }
  | {
      status: 'offline';
      reason: 'signed_out' | 'refused' | 'unavailable';
      /** The server's own words for a refusal (a paused seat, say), when it sent any. */
      message?: string | undefined;
    };

/** Waits between tries to bring the line up after a network or server failure, then repeats the last. */
export const LINE_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

/** A failure that may pass by itself: no network, a server error, or the line not connecting. */
function isTransient(error: unknown): boolean {
  if (error instanceof NetworkError) return true;
  if (error instanceof ApiError) return error.status >= 500;
  return error instanceof VoiceError && error.code === 'connect_failed';
}

function offlineStatus(error: unknown): LineStatus {
  if (isUnauthorized(error)) return { status: 'offline', reason: 'signed_out' };
  if (isTransient(error)) return { status: 'offline', reason: 'unavailable' };
  return {
    status: 'offline',
    reason: 'refused',
    message: error instanceof ApiError ? error.message : undefined,
  };
}

export interface CallSessionValue {
  /** Whether the phone line is up, or null when the workspace has no real phone line. */
  line: LineStatus | null;
  /** Tries to bring the line up now (the banner's Try now). */
  retryLine(): void;
  /** Goes to sign-in and back to this page afterwards. */
  signIn(): void;
  /** The signed-in user's call in progress, from the server (kept fresh by realtime). */
  active: Call | null;
  /** The call ringing for this desk (from the phone line's invite or the server), or null. */
  incoming: IncomingRing | null;
  /**
   * A second call ringing while `current` is live, or null. It is never answered here: one call at
   * a time (the server and the line both hold to it), so it can be declined, and it becomes
   * `incoming` if it still rings when the live call ends.
   */
  waiting: IncomingRing | null;
  /** Declines the waiting call only; the live call is not touched. Resolves to the error, if any. */
  declineWaiting(): Promise<CallSessionError | null>;
  /** Rejects a call that is ringing only on this browser's line (the server has no record yet). */
  declineInvite(): void;
  /** The call this session shows: the one in progress, or the one that just ended. */
  current: Call | null;
  /**
   * True while `current` is live but runs somewhere else (the mobile app, another tab, or this page
   * before a reload): its microphone and line are not here, so Mute, the keypad and, once it has
   * been answered, Hang up cannot reach it.
   */
  elsewhere: boolean;
  /** True while the call this session shows is known but its details are still loading. */
  loadingCurrent: boolean;
  /**
   * When this browser's leg of `current` ended (our hangup, or the SDK saw the far end hang up),
   * in ms since the epoch; null otherwise. The server's state confirms it a few seconds later
   * through the provider event, so the panel shows the call as ended without waiting for that.
   */
  lineEndedAt: number | null;
  /** True from pressing Call until the voice client has started dialing. */
  dialing: boolean;
  dial(input: DialInput): Promise<void>;
  /** Dials the last number again (after the microphone was allowed, say). */
  retry(): Promise<void>;
  hangup(): Promise<void>;
  /**
   * Resolves to the error when answering failed, or null once the call is answered (or when it
   * stopped ringing before it could be). The line is never answered before the server's
   * `POST /calls/{id}/answer`, which holds the call's first minutes: `callId` is null while only
   * the phone line's invite is known, and the server's record is then found first, for up to
   * 15 s while the line rings. Without one, nothing is answered and the call keeps ringing.
   */
  answer(callId: string | null): Promise<CallSessionError | null>;
  mute: { muted: boolean; toggle(): void };
  sendDigits(digits: string): void;
  /**
   * The live call's microphone and far-side audio streams, for level meters. Read it when needed
   * (it is not state): the streams appear a moment after the call connects.
   */
  audioStreams(): CallAudioStreams;
  error: CallSessionError | null;
  clearError(): void;
  /** Forgets a call that has ended, so the Calls page goes back to the dialer and recents. */
  dismiss(): void;
  /** The ended call waiting for an outcome, or null; `closeOutcome` hides the dialog. */
  outcomeCall: Call | null;
  /** Opens the outcome dialog for an ended call (one that was skipped, say). */
  openOutcome(callId: string): void;
  closeOutcome(): void;
  realtime: RealtimeStatus;
}

const CallSessionContext = createContext<CallSessionValue | null>(null);

/** Re-mint the voice token when it has less than this left. */
const TOKEN_MARGIN_MS = 60_000;
/** While the realtime socket is down, poll the call in progress this often. */
const FALLBACK_POLL_MS = 3_000;
/** Once the line has ended here, poll the server this often until it confirms the end. */
const ENDING_POLL_MS = 1_000;
/** ...for at most this many polls; realtime (or the fallback poll) carries on after that. */
const ENDING_POLL_LIMIT = 20;
/** While a call rings on the line but the server has no record of it yet, ask this often... */
const INVITE_POLL_MS = 1_000;
/** ...and, once Answer is pressed, look for the record this often, for at most this many tries. */
const RECORD_RETRY_MS = 1_000;
const RECORD_TRIES = 15;
/** A record made up to this long after its ring was declined here is still that declined call. */
export const DECLINED_RECORD_MS = 60_000;
/** With a real provider, check the always-on line this often (re-minting near token expiry). */
const LINE_REFRESH_MS = 10 * 60_000;

interface HeldClient {
  client: VoiceClient;
  provider: VoiceProvider;
  expiresAt: number;
  /** The SDK gave up on this line: it is replaced as soon as no call is live. */
  lost?: boolean;
}

function browserGetUserMedia(): GetUserMedia | undefined {
  const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
  if (!devices?.getUserMedia) return undefined;
  return devices.getUserMedia.bind(devices) as unknown as GetUserMedia;
}

function toSessionError(error: unknown): CallSessionError {
  if (error instanceof VoiceError || error instanceof ApiError || error instanceof NetworkError) {
    return error;
  }
  return new ApiError(0, 'Unexpected error', 'internal_error');
}

/** The server refused because no voice provider applies (Telnyx was disconnected elsewhere, say). */
const isNotConfigured = (error: unknown): boolean =>
  error instanceof ApiError && error.code === 'voice_not_configured';

/** Asks the server for a fresh voice token. */
async function mintToken() {
  return throwIfFailed(await api.POST('/api/v1/voice/token'), 'Could not start the phone line.');
}

const isIncomingRinging = (call: Call | null | undefined): boolean =>
  call?.direction === 'inbound' && call.state === 'ringing';

/**
 * Owns the browser phone line for the signed-in desk: the voice client (minted from
 * `POST /voice/token` on first use and re-minted near expiry), the call this session shows, mute,
 * and which ended call still waits for an outcome. Mounted once in the `_app` layout.
 *
 * Disconnecting Telnyx, or a voice status that names another provider, drops the client and its
 * token, so the next call mints a fresh one. A call in progress keeps its line until it ends.
 */
export function CallSessionProvider({
  realtimeStatus,
  onUnauthorized,
  onSignIn,
  children,
}: {
  realtimeStatus: RealtimeStatus;
  /** Told when minting the line's token came back 401 (the app's sign-out handler). */
  onUnauthorized?: ((error: unknown) => void) | undefined;
  /** Opens sign-in, keeping the person's place. */
  onSignIn?: (() => void) | undefined;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const activeQuery = useActiveCall();
  const statusProvider = useVoiceStatus().data?.provider;
  // mutateAsync is stable, so the callbacks below (and the context value) stay stable too.
  const { mutateAsync: startCall } = useStartCall();
  const { mutateAsync: cancelCall } = useCancelCall();
  const { mutateAsync: answerCall } = useAnswerCall();

  const [currentId, setCurrentId] = useState<string | null>(null);
  /** The last call this tab dialed or answered: its line runs in this page. */
  const [ownId, setOwnId] = useState<string | null>(null);
  const [dialing, setDialing] = useState(false);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState<CallSessionError | null>(null);
  const [outcomeId, setOutcomeId] = useState<string | null>(null);
  const [lineEnded, setLineEnded] = useState<{ id: string; at: number } | null>(null);
  /** A call ringing on this browser's line, from the provider's invite. */
  const [invite, setInvite] = useState<IncomingInvite | null>(null);
  /** The last waiting call declined here: its record may still say ringing for a while. */
  const [declined, setDeclined] = useState<{ from: string; at: number } | null>(null);
  const [lineStatus, setLineStatus] = useState<LineStatus>({ status: 'connecting' });
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;

  /** The line new calls use. */
  const held = useRef<HeldClient | null>(null);
  /**
   * A line taken out of use while a call was live (Telnyx disconnected, or the provider changed):
   * the call may run on it, so it stays up for that call, is never reused, and is dropped once the
   * call ends. No other line is built while it is up, or while any call is live: a second SDK in
   * this page could take the call over (Telnyx resumes the session it finds in the page's storage)
   * or log it out (Plivo gives every client in a page one shared instance). The next line comes up
   * once the call has ended (the keep-up effect).
   */
  const retired = useRef<VoiceClient | null>(null);
  /** Whether the shown call is live, for the callbacks below that must stay stable. */
  const liveNow = useRef(false);
  /** The line being minted: callers that need one meanwhile share it, so only one is built. */
  const pendingLine = useRef<Promise<VoiceClient> | null>(null);
  /** The voice client reports a leg's end through this, so the client never holds a stale closure. */
  const onLineEnded = useRef<(callId: string) => void>(() => undefined);
  /** Likewise for a line its SDK gave up on. */
  const onLineLost = useRef<(client: VoiceClient) => void>(() => undefined);
  /** Likewise for the line's invite and its end before it was answered here. */
  const onInvite = useRef<(invite: IncomingInvite) => void>(() => undefined);
  const onInviteEnded = useRef<() => void>(() => undefined);
  /**
   * The invite ringing on the line now, and a count that moves on every new invite, its end and a
   * decline: an answer still on its way checks it did not move before the server answers.
   */
  const ringingInvite = useRef<IncomingInvite | null>(null);
  const inviteTurn = useRef(0);
  /** Bumped on every retire, so a token minted across a disconnect is never kept. */
  const generation = useRef(0);
  const busy = useRef(false);
  const mutedRef = useRef(false);
  const lastDial = useRef<DialInput | null>(null);
  /** Calls whose outcome was asked for already, or that never really started. */
  const noPrompt = useRef(new Set<string>());
  /** Calls created but never dialed (the voice client failed): never adopted, never logged. */
  const abandoned = useRef(new Set<string>());
  /** Pending hangup fallbacks (cancel a call still pre-connect), cleared on unmount. */
  const fallbacks = useRef(new Set<ReturnType<typeof setTimeout>>());

  const active = activeQuery.data ?? null;
  const currentQuery = useCall(currentId ?? undefined);
  const current = currentId ? (currentQuery.data ?? null) : null;
  const loadingCurrent = currentId !== null && current === null && currentQuery.isPending;
  const outcomeQuery = useCall(outcomeId ?? undefined);
  const outcomeCall = outcomeId ? (outcomeQuery.data ?? null) : null;
  const live = current !== null && isLiveState(current.state);
  const elsewhere = live && current?.id !== ownId;
  /** The call ringing for this desk, whether or not another one is live. */
  const ring = useMemo<IncomingRing | null>(() => {
    const record = active && isIncomingRinging(active) && ownId !== active.id ? active : null;
    // While a call is live, the record must be the one the line rings for: Decline cancels it.
    const other = live && invite && record && !inviteMatchesCall(invite.from, record);
    const wasDeclined =
      declined !== null &&
      invite === null &&
      record !== null &&
      inviteMatchesCall(declined.from, record) &&
      Date.parse(record.createdAt) < declined.at + DECLINED_RECORD_MS;
    if (record && !other && !wasDeclined) {
      return {
        callId: record.id,
        fromE164: record.fromE164,
        callerName: invite?.name ?? null,
        contact: record.contact,
        invite,
      };
    }
    if (invite) {
      return {
        callId: null,
        fromE164: invite.from,
        callerName: invite.name,
        contact: null,
        invite,
      };
    }
    return null;
  }, [active, invite, live, ownId, declined]);
  const incoming = live ? null : ring;
  const waiting = live ? ring : null;
  // A retired line is dropped once the call it carried has ended. This runs before the keep-up
  // effect below, which then brings the next line up.
  useEffect(() => {
    liveNow.current = live;
    if (live || !retired.current) return;
    retired.current.disconnect();
    retired.current = null;
  }, [live]);

  // A reload would end a call this tab dialed or answered: pages that offer one hold it meanwhile
  // (lib/call-in-progress). It counts from the dial until the server's record of the call ends, or
  // until this tab's leg of a connected call ends: then nothing is left on this page. A call hung
  // up here before anyone answered keeps it until the server's record ends, so the cancel that may
  // follow (lib/hangup.ts, at most 10 s later) still has this page. A call this tab only shows
  // (from the mobile app or another tab) runs on another line and does not count.
  const ownQuery = useCall(ownId ?? undefined);
  const ownCall = ownId ? (ownQuery.data ?? null) : null;
  const ownLegEnded = ownId !== null && lineEnded?.id === ownId;
  const ownLive =
    ownId !== null &&
    (ownCall
      ? isLiveState(ownCall.state) && (!ownLegEnded || isPreConnect(ownCall.state))
      : ownQuery.isPending);
  const inProgress = dialing || ownLive;
  useEffect(() => {
    setCallInProgress(inProgress);
  }, [inProgress]);
  // A call ringing in holds off the pages' own reloads too, with no prompt (lib/call-in-progress).
  const ringingIn = isIncomingRinging(active);
  useEffect(() => {
    setCallRinging(ringingIn);
  }, [ringingIn]);
  useEffect(
    () => () => {
      setCallInProgress(false);
      setCallRinging(false);
    },
    [],
  );
  const lineEndedAt = current !== null && lineEnded?.id === current.id ? lineEnded.at : null;

  // The leg ended here: remember when, and ask the server at once rather than waiting for realtime.
  useEffect(() => {
    onLineEnded.current = (callId: string) => {
      setLineEnded((prev) => (prev?.id === callId ? prev : { id: callId, at: Date.now() }));
      void queryClient.invalidateQueries({ queryKey: callKey(callId) });
      void queryClient.invalidateQueries({ queryKey: activeCallKey });
    };
  }, [queryClient]);

  // The provider's invite reached this browser: ring now, and ask the server for the call it is
  // about to create. The record arrives through realtime, or the poll below.
  useEffect(() => {
    onInvite.current = (next: IncomingInvite) => {
      ringingInvite.current = next;
      inviteTurn.current += 1;
      setInvite(next);
      setDeclined(null);
      void queryClient.invalidateQueries({ queryKey: activeCallKey });
    };
    onInviteEnded.current = () => {
      ringingInvite.current = null;
      inviteTurn.current += 1;
      setInvite(null);
      void queryClient.invalidateQueries({ queryKey: activeCallKey });
    };
  }, [queryClient]);

  // Until the server's record of the ringing call exists, ask for it every second (for 30 s).
  const waitingForRecord = invite !== null && !isIncomingRinging(active);
  useEffect(() => {
    if (!waitingForRecord) return;
    let polls = 0;
    const id = setInterval(() => {
      polls += 1;
      void queryClient.invalidateQueries({ queryKey: activeCallKey });
      if (polls >= 30) clearInterval(id);
    }, INVITE_POLL_MS);
    return () => clearInterval(id);
  }, [waitingForRecord, queryClient]);

  useEffect(
    () => () => {
      for (const timer of fallbacks.current) clearTimeout(timer);
      fallbacks.current.clear();
      held.current?.client.disconnect();
      retired.current?.disconnect();
    },
    [],
  );

  /**
   * Takes the line new calls use out of use. While a call is live it may run on that line, so the
   * line becomes the retired one and stays up until the call ends; otherwise it disconnects now.
   */
  const dropLine = useCallback(() => {
    const line = held.current;
    held.current = null;
    if (!line) return;
    if (liveNow.current && !retired.current) retired.current = line.client;
    else line.client.disconnect();
  }, []);

  /** The line the shown call runs on: the retired one while it still carries the call. */
  const callLine = useCallback(
    (): VoiceClient | null => retired.current ?? held.current?.client ?? null,
    [],
  );

  /** Drops the voice client and its token now, or once the live call on it ends. */
  const retireClient = useCallback(() => {
    generation.current += 1;
    dropLine();
  }, [dropLine]);

  useEffect(() => onVoiceDisconnected(retireClient), [retireClient]);

  // The status names another provider (Telnyx connected or disconnected elsewhere, say).
  useEffect(() => {
    if (statusProvider && held.current && held.current.provider !== statusProvider) {
      retireClient();
    }
  }, [statusProvider, retireClient]);

  // A call already in progress (after a reload, or answered elsewhere) becomes this session's call.
  useEffect(() => {
    if (currentId || !active || isIncomingRinging(active) || abandoned.current.has(active.id)) {
      return;
    }
    setCurrentId(active.id);
  }, [active, currentId]);

  // An abandoned call that has ended (released, or hung up after a failed release) leaves the
  // panel: it never happened, so there is nothing to show or log.
  useEffect(() => {
    if (current && abandoned.current.has(current.id) && !isLiveState(current.state)) {
      setCurrentId(null);
    }
  }, [current]);

  // The server cut the call for lack of credit (it also hung up the provider leg): drop this
  // browser's line too, so the audio stops even if the provider's hangup has not reached it yet.
  const cutLines = useRef(new Set<string>());
  useEffect(() => {
    if (current?.hangupCause !== 'cut_off' || isLiveState(current.state)) return;
    if (lineEndedAt !== null || cutLines.current.has(current.id)) return;
    cutLines.current.add(current.id);
    void callLine()
      ?.hangup(current.id)
      .catch(() => undefined);
  }, [current, lineEndedAt, callLine]);

  // When the call ends without an outcome, ask for one, once.
  useEffect(() => {
    if (!current || isLiveState(current.state) || current.outcome !== null) return;
    if (noPrompt.current.has(current.id)) return;
    noPrompt.current.add(current.id);
    setOutcomeId(current.id);
  }, [current]);

  // Realtime keeps the call fresh; if the socket is down, poll so the panel never freezes. Once the
  // line has ended here, poll fast for a while so the server's end (and the outcome prompt) lands
  // within a second or so of the provider event instead of whenever realtime next fans out.
  const liveId = current && isLiveState(current.state) ? current.id : null;
  const ending = liveId !== null && lineEndedAt !== null;
  useEffect(() => {
    if (!liveId || (!ending && realtimeStatus === 'open')) return;
    let polls = 0;
    const id = setInterval(
      () => {
        void queryClient.invalidateQueries({ queryKey: callKey(liveId) });
        void queryClient.invalidateQueries({ queryKey: activeCallKey });
        polls += 1;
        if (ending && polls >= ENDING_POLL_LIMIT && realtimeStatus === 'open') clearInterval(id);
      },
      ending ? ENDING_POLL_MS : FALLBACK_POLL_MS,
    );
    return () => clearInterval(id);
  }, [liveId, ending, realtimeStatus, queryClient]);

  // Idle too: with the socket down, nothing else would ever tell this page a call is ringing.
  useEffect(() => {
    if (liveId || realtimeStatus === 'open') return;
    const id = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: activeCallKey });
    }, FALLBACK_POLL_MS);
    return () => clearInterval(id);
  }, [liveId, realtimeStatus, queryClient]);

  /** Mints a token and logs a new line in, in place of the held one. */
  const mintLine = useCallback(async (): Promise<VoiceClient> => {
    const minting = generation.current;
    let token: Awaited<ReturnType<typeof mintToken>>;
    try {
      token = await mintToken();
    } catch (caught) {
      // Never silent: the banner shows it, and the console gets a warning with no token in it.
      warn('The phone line is offline: the voice token could not be minted.', {
        status: caught instanceof ApiError ? caught.status : null,
        code: caught instanceof ApiError ? caught.code : null,
        network: caught instanceof NetworkError,
      });
      setLineStatus(offlineStatus(caught));
      if (isUnauthorized(caught)) unauthorizedRef.current?.(caught);
      throw caught;
    }
    // A call went live while the token was minted: the line it may run on stays (see `retired`).
    const line = held.current;
    if (line && liveNow.current) return line.client;
    if (retired.current) throw new VoiceError('connect_failed');
    // No call is live here, or there is no old line: the old line goes before the new one logs in.
    dropLine();
    const client: VoiceClient = createVoiceClient(token.provider, {
      getUserMedia: browserGetUserMedia(),
      // A scripted fake event that could not be posted after dial returned.
      fake: { onError: (cause) => setError(new VoiceError('dial_failed', { cause })) },
      // An SDK error after connect (the socket dropped, say), and the moment a leg ends here.
      telnyx: {
        onError: (voiceError) => setError(voiceError),
        onLineLost: () => onLineLost.current(client),
        onCallEnded: (callId) => onLineEnded.current(callId),
        onIncoming: (next) => onInvite.current(next),
        onIncomingEnded: () => onInviteEnded.current(),
      },
      plivo: {
        onError: (voiceError) => setError(voiceError),
        onCallEnded: (callId) => onLineEnded.current(callId),
      },
    });
    try {
      await client.connect({
        provider: token.provider,
        token: token.token,
        ringPhones: token.ringPhones,
      });
    } catch (caught) {
      warn('The phone line is offline: it could not connect.', {
        code: caught instanceof VoiceError ? caught.code : null,
      });
      setLineStatus(offlineStatus(caught));
      throw caught;
    }
    if (generation.current !== minting) {
      // Telnyx was disconnected (or the provider changed) while this token was minted.
      client.disconnect();
      throw new VoiceError('connect_failed');
    }
    held.current = { client, provider: token.provider, expiresAt: Date.parse(token.expiresAt) };
    setLineStatus({ status: 'ready' });
    return client;
  }, [dropLine]);

  /**
   * The line to use. The held one while its token is fresh, and while a call is live or rings on it
   * even past that: the token only matters at login, and a new line during a call could cut it off
   * (see `retired`). Otherwise a new line, minted once however many callers ask for it meanwhile.
   */
  const ensureClient = useCallback((): Promise<VoiceClient> => {
    const line = held.current;
    const inUse = liveNow.current || line?.client.hasIncoming?.() === true;
    if (line && !line.lost && (inUse || line.expiresAt - Date.now() > TOKEN_MARGIN_MS)) {
      return Promise.resolve(line.client);
    }
    if (retired.current) return Promise.reject(new VoiceError('connect_failed'));
    if (!pendingLine.current) {
      pendingLine.current = mintLine().finally(() => {
        pendingLine.current = null;
      });
    }
    return pendingLine.current;
  }, [mintLine]);

  // Inbound calls need the line up before they ring: the provider delivers a call only to a
  // client that is already connected, and answers "unavailable" (SIP 480) at once otherwise. So
  // with a real provider, connect as soon as the desk loads and keep the line fresh (ensureClient
  // re-mints only near expiry). While a call is live the line stays as it is (see `retired`):
  // keep-up stops, and runs again once the call has ended, after the effect above has dropped a
  // retired line, which brings the next line up. No microphone prompt here: that waits for Call or
  // Answer. A failure is shown by the line banner (mintLine sets the status). A network or server
  // failure retries with a growing wait (LINE_RETRY_MS); a 401 or a refused token does not, as only
  // signing in again fixes it, though one 401 is tried again after a few seconds in case the
  // session was only being replaced (two-factor).
  const lineHeld = useSyncExternalStore(onVoiceLineHold, isVoiceLineHeld);
  const liveProvider = !lineHeld && (statusProvider === 'telnyx' || statusProvider === 'plivo');
  const keepUpNow = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!liveProvider || live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tries = 0;
    let stopped = false;
    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const keepUp = () => {
      clear();
      if (liveNow.current || retired.current) return;
      void ensureClient().then(
        () => {
          tries = 0;
          setLineStatus({ status: 'ready' });
        },
        (error: unknown) => {
          if (stopped) return;
          const retryable = isTransient(error) || (isUnauthorized(error) && tries === 0);
          if (!retryable) return;
          const wait = LINE_RETRY_MS[Math.min(tries, LINE_RETRY_MS.length - 1)] ?? 60_000;
          tries += 1;
          timer = setTimeout(keepUp, wait);
        },
      );
    };
    keepUpNow.current = () => {
      tries = 0;
      keepUp();
    };
    keepUp();
    const id = setInterval(keepUp, LINE_REFRESH_MS);
    return () => {
      stopped = true;
      clear();
      clearInterval(id);
      keepUpNow.current = () => undefined;
    };
  }, [liveProvider, live, ensureClient]);

  // The SDK gave up on the held line (a long outage): nothing would ring here again, so say so and
  // bring up a new line, with the keep-up's growing wait. During a call that waits for its end.
  useEffect(() => {
    onLineLost.current = (client) => {
      if (held.current?.client !== client) return;
      held.current.lost = true;
      warn('The phone line was lost: it could not reconnect.', {});
      setLineStatus({ status: 'offline', reason: 'unavailable' });
      keepUpNow.current();
    };
  }, []);

  const retryLine = useCallback(() => {
    setLineStatus({ status: 'connecting' });
    keepUpNow.current();
  }, []);
  const signIn = useCallback(() => onSignIn?.(), [onSignIn]);

  const dial = useCallback(
    async (input: DialInput) => {
      if (busy.current) return;
      // One call at a time, as the server allows, and the panel shows one call.
      if (live) {
        setError(new ApiError(409, 'Another call is in progress.', 'call_in_progress'));
        return;
      }
      busy.current = true;
      setDialing(true);
      setError(null);
      lastDial.current = input;
      let createdId: string | null = null;
      try {
        const client = await ensureClient();
        const created = await startCall({
          ...(input.to === undefined ? {} : { to: input.to }),
          ...(input.contactId === undefined ? {} : { contactId: input.contactId }),
          reviewConfirmed: input.reviewConfirmed,
          ...(input.attestation === undefined ? {} : { attestation: input.attestation }),
          ...(input.dialItemId === undefined ? {} : { dialItemId: input.dialItemId }),
        });
        createdId = created.call.id;
        setOwnId(created.call.id);
        mutedRef.current = false;
        setMuted(false);
        setCurrentId(created.call.id);
        await client.dial({
          callId: created.call.id,
          to: created.dial.to,
          from: created.dial.from,
          clientState: created.dial.clientState,
        });
      } catch (caught) {
        if (createdId && caught instanceof VoiceError) {
          // Nothing reached the provider: cancel the call so its hold is released, and never ask
          // for an outcome of a call that did not happen. It stays the current call until the
          // cancel lands, so a failed cancel leaves it on screen with Hang up to try again.
          abandoned.current.add(createdId);
          noPrompt.current.add(createdId);
          try {
            await cancelCall(createdId);
            setCurrentId(null);
          } catch (cancelError) {
            setError(new ReleaseFailedError({ cause: cancelError }));
            return;
          }
        }
        if (isNotConfigured(caught)) {
          void queryClient.invalidateQueries({ queryKey: voiceStatusKey });
        }
        // A call guard refused (calling hours, the daily cap, a reason): the dial check asks the
        // server again, so the dialer shows why and what to do.
        if (isGuardRefusal(caught)) {
          void queryClient.invalidateQueries({ queryKey: preflightRoot });
        }
        setError(toSessionError(caught));
      } finally {
        busy.current = false;
        setDialing(false);
      }
    },
    [live, ensureClient, startCall, cancelCall, queryClient],
  );

  const retry = useCallback(async () => {
    if (lastDial.current) await dial(lastDial.current);
  }, [dial]);

  // R30: a dialed call ends through the provider leg and the provider's event settles it; only a
  // call that never reached the provider is canceled directly (see lib/hangup.ts).
  const hangup = useCallback(async () => {
    const call = current;
    if (!call || !isLiveState(call.state)) return;
    setError(null);
    const neverDialed = abandoned.current.has(call.id);
    if (elsewhere) {
      // Its line is not in this page. Before an answer the server can still cancel it; after that
      // only the device it runs on can end it, and the panel says so instead of offering Hang up.
      if (!isPreConnect(call.state)) return;
      try {
        await cancelCall(call.id);
      } catch (caught) {
        setError(toSessionError(caught));
      }
      return;
    }
    try {
      await hangupCall({
        callId: call.id,
        neverDialed,
        endLeg: async (id) => {
          try {
            const client = callLine() ?? (await ensureClient());
            await client.hangup(id);
          } catch (cause) {
            throw new VoiceError('hangup_failed', { cause });
          }
        },
        cancel: (id) => cancelCall(id),
        stateOf: (id) => queryClient.getQueryData<Call>(callKey(id))?.state,
        report: (failure) => setError(toSessionError(failure)),
        later: (fn, ms) => {
          const timer = setTimeout(() => {
            fallbacks.current.delete(timer);
            fn();
          }, ms);
          fallbacks.current.add(timer);
        },
      });
      if (neverDialed) setCurrentId(null);
    } catch (caught) {
      // Only a never-dialed call's cancel rejects: it is still held on the server.
      setError(new ReleaseFailedError({ cause: caught }));
    }
  }, [current, elsewhere, cancelCall, ensureClient, callLine, queryClient]);

  /**
   * The server's record of the call ringing on this line: among the workspace's inbound calls that
   * still ring and that nobody else answered (any member's line rings for them), the one whose
   * caller rings here, asked for through the API once a second. `gone` when the line stopped
   * ringing first (the caller left, or another device answered), `missing` when no record turned
   * up within RECORD_TRIES tries.
   */
  const findRingingRecord = useCallback(
    async (
      client: VoiceClient,
      ringingFrom: string,
    ): Promise<{ kind: 'found'; call: Call } | { kind: 'gone' } | { kind: 'missing' }> => {
      for (let attempt = 0; attempt < RECORD_TRIES; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY_MS));
        if (!client.hasIncoming?.()) return { kind: 'gone' };
        const calls = await fetchRingingCalls().catch(() => []);
        const found = pickRingingCall(ringingFrom, calls.filter(isIncomingRinging));
        if (found) return { kind: 'found', call: found };
      }
      return { kind: 'missing' };
    },
    [],
  );

  const answer = useCallback(
    async (callId: string | null): Promise<CallSessionError | null> => {
      if (busy.current) return null;
      // One call at a time: the server refuses a second answer anyway, and a line minted for it
      // now could cut the live call off.
      if (live) {
        const refused = new ApiError(409, 'Another call is in progress.', 'call_in_progress');
        setError(refused);
        return refused;
      }
      busy.current = true;
      setError(null);
      try {
        const client = await ensureClient();
        // The provider's invite is ringing on this line: it is answered there, but only after the
        // server's answer, which holds the call's first minutes. A blocked microphone fails here,
        // before the server holds anything.
        const onLine = client.hasIncoming?.() === true && client.answerIncoming !== undefined;
        const turn = inviteTurn.current;
        const ringingFrom = ringingInvite.current?.from ?? '';
        if (onLine) await checkMicrophone(browserGetUserMedia());
        let id = callId;
        let record: Call | null = null;
        if (id === null) {
          if (!onLine) throw new VoiceError('dial_failed');
          const found = await findRingingRecord(client, ringingFrom);
          // Nothing left to answer: the invite's end has already closed the dialog.
          if (found.kind === 'gone') return null;
          if (found.kind === 'missing') throw new VoiceError('answer_not_ready');
          id = found.call.id;
          record = found.call;
        } else {
          const known = queryClient.getQueryData<Call | null>(activeCallKey);
          record = known?.id === id ? known : null;
        }
        if (onLine) {
          // Declined, ended or replaced by another call's invite while this answer waited: the
          // line no longer rings for the call the server would answer, so nothing is answered.
          if (inviteTurn.current !== turn || !client.hasIncoming?.()) return null;
          // The line rings for another caller than the record's (two calls at once).
          if (record && !inviteMatchesCall(ringingFrom, record)) {
            throw new VoiceError('answer_not_ready');
          }
        }
        const answered = await answerCall(id);
        // The same check after the server's answer: an invite that came in during it replaced this
        // one on the line, and answering the line now would put the caller of another call through.
        // The answered call then rings out, and its hold is let go when it ends.
        if (onLine && (inviteTurn.current !== turn || !client.hasIncoming?.())) return null;
        const adopt = (callIdToShow: string) => {
          setOwnId(callIdToShow);
          mutedRef.current = false;
          setMuted(false);
          setCurrentId(callIdToShow);
        };
        if (onLine && client.answerIncoming) {
          // Should the line fail to answer, the call keeps ringing here: Answer may be pressed
          // again (the server takes the same person's second answer as a retry), or Decline.
          await client.answerIncoming(id);
          setInvite(null);
          adopt(id);
          return null;
        }
        adopt(id);
        try {
          await client.answer({ callId: id, clientState: answered.dial.clientState });
        } catch (caught) {
          await client.hangup(id).catch(() => undefined);
          throw caught;
        }
        return null;
      } catch (caught) {
        if (isNotConfigured(caught)) {
          void queryClient.invalidateQueries({ queryKey: voiceStatusKey });
        }
        const failure = toSessionError(caught);
        setError(failure);
        return failure;
      } finally {
        busy.current = false;
      }
    },
    [live, ensureClient, answerCall, findRingingRecord, queryClient],
  );

  const declineInvite = useCallback(() => {
    ringingInvite.current = null;
    inviteTurn.current += 1;
    callLine()?.declineIncoming?.();
    setInvite(null);
  }, [callLine]);

  const declineWaiting = useCallback(async (): Promise<CallSessionError | null> => {
    if (!waiting) return null;
    const onLine = ringingInvite.current !== null;
    if (onLine) {
      setDeclined({ from: ringingInvite.current?.from ?? '', at: Date.now() });
      declineInvite();
    }
    if (waiting.callId === null) return null;
    try {
      await cancelCall(waiting.callId);
      return null;
    } catch (caught) {
      // Off this line already, which is what was asked; the server lets the rest ring out.
      return onLine ? null : toSessionError(caught);
    } finally {
      // The live call is the newest one again.
      void queryClient.invalidateQueries({ queryKey: activeCallKey });
    }
  }, [waiting, declineInvite, cancelCall, queryClient]);

  const toggleMute = useCallback(() => {
    const line = callLine();
    // Never say Muted for a microphone this page does not control.
    if (elsewhere || !line) return;
    const next = !mutedRef.current;
    line.setMuted(next);
    mutedRef.current = next;
    setMuted(next);
  }, [callLine, elsewhere]);

  const sendDigits = useCallback(
    (digits: string) => {
      if (elsewhere) return;
      callLine()?.sendDigits(digits);
    },
    [callLine, elsewhere],
  );

  const audioStreams = useCallback(
    (): CallAudioStreams => callLine()?.audioStreams?.() ?? NO_CALL_AUDIO,
    [callLine],
  );

  const clearError = useCallback(() => setError(null), []);
  const closeOutcome = useCallback(() => setOutcomeId(null), []);
  const openOutcome = useCallback((callId: string) => setOutcomeId(callId), []);
  const dismiss = useCallback(() => {
    if (current && isLiveState(current.state)) return;
    setCurrentId(null);
  }, [current]);

  const value = useMemo<CallSessionValue>(
    () => ({
      line: liveProvider ? lineStatus : null,
      retryLine,
      signIn,
      active,
      incoming,
      waiting,
      declineWaiting,
      declineInvite,
      current,
      elsewhere,
      loadingCurrent,
      lineEndedAt,
      dialing,
      dial,
      retry,
      hangup,
      answer,
      mute: { muted, toggle: toggleMute },
      sendDigits,
      audioStreams,
      error,
      clearError,
      dismiss,
      outcomeCall,
      openOutcome,
      closeOutcome,
      realtime: realtimeStatus,
    }),
    [
      liveProvider,
      lineStatus,
      retryLine,
      signIn,
      active,
      incoming,
      waiting,
      declineWaiting,
      declineInvite,
      current,
      elsewhere,
      loadingCurrent,
      lineEndedAt,
      dialing,
      dial,
      retry,
      hangup,
      answer,
      muted,
      toggleMute,
      sendDigits,
      audioStreams,
      error,
      clearError,
      dismiss,
      outcomeCall,
      openOutcome,
      closeOutcome,
      realtimeStatus,
    ],
  );

  return <CallSessionContext.Provider value={value}>{children}</CallSessionContext.Provider>;
}

export function useCallSession(): CallSessionValue {
  const value = useContext(CallSessionContext);
  if (!value) throw new Error('useCallSession must be used inside CallSessionProvider');
  return value;
}
