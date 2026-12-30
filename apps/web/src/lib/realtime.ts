import {
  type QueryClient,
  type QueryFilters,
  type QueryKey,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { meQueryKey } from './api';
import {
  activeCallKey,
  callKey,
  callStateRank,
  callsListRoot,
  callsRoot,
  isEndedCallState,
  voicemailsKey,
} from './calls';
import { channelsKey, conversationKey, conversationsRoot, sendersKey, threadKey } from './inbox';
import { type Message, type ThreadData, upsertThreadMessage } from './inbox-cache';
import { closeAction, leaveEndedWorkspace } from './membership';
import { type RealtimeStatus, setRealtimeStatus } from './realtime-status';
import { notifyVoiceDisconnected } from './voice-events';
import { walletKey } from './wallet';

export type { RealtimeStatus } from './realtime-status';

const REALTIME_PATH = '/api/v1/realtime';
const PING_INTERVAL_MS = 25_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

export function realtimeUrl(location: { protocol: string; host: string }): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}${REALTIME_PATH}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What an edition's extension hears from the socket: its own `ext.<name>` frames (the core
 * applies nothing from them), and `reconnected` after the socket came back, when frames may have
 * been missed.
 */
export type ExtensionRealtimeEvent =
  | { type: `ext.${string}`; data: unknown; queryClient: QueryClient }
  | { type: 'reconnected'; queryClient: QueryClient };

export type ExtensionRealtimeListener = (event: ExtensionRealtimeEvent) => void;

const extensionListeners = new Set<ExtensionRealtimeListener>();

/** Registers an extension's listener; returns the function that removes it. */
export function onExtensionRealtime(listener: ExtensionRealtimeListener): () => void {
  extensionListeners.add(listener);
  return () => {
    extensionListeners.delete(listener);
  };
}

const holds = new Set<symbol>();
const pauseStopListeners = new Set<() => void>();

/**
 * Calls `listener` whenever the socket stops because access to the workspace was paused (close
 * 4402), so an edition can bring the live connection back if a fresh read says the pause is over
 * (a late close from a seat change that was already undone). Returns the unsubscribe function.
 */
export function onRealtimePauseStop(listener: () => void): () => void {
  pauseStopListeners.add(listener);
  return () => {
    pauseStopListeners.delete(listener);
  };
}

/**
 * Keeps the socket from reconnecting while an edition knows the API would refuse it (a paused
 * member: every attempt would only open and refuse again). Returns the function that lifts the hold.
 * A held socket still checks every 30 seconds, without a request, whether the hold was lifted.
 */
export function holdRealtime(): () => void {
  const hold = Symbol('realtime hold');
  holds.add(hold);
  return () => {
    holds.delete(hold);
  };
}

/** Each listener in turn; one that throws does not stop the others (the error still surfaces). */
function tellExtensions(event: ExtensionRealtimeEvent): void {
  for (const listener of extensionListeners) {
    try {
      listener(event);
    } catch (error) {
      surface(error);
    }
  }
}

/** Extension frames are named `ext.<something>`; the core leaves them to the listeners. */
const isExtensionType = (type: unknown): type is `ext.${string}` =>
  typeof type === 'string' && type.startsWith('ext.') && type.length > 4;

interface CallLike {
  id: string;
  userId: string;
  state: string;
}

/** The fields the call UI reads; anything less is refetched rather than cached. */
function isCall(value: unknown): value is CallLike {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.userId === 'string' &&
    typeof value.state === 'string' &&
    typeof value.direction === 'string' &&
    typeof value.createdAt === 'string'
  );
}

const WALLET_NUMBER_FIELDS = [
  'balanceMicros',
  'heldMicros',
  'availableMicros',
  'periodSpendMicros',
] as const;

function isWallet(value: unknown): boolean {
  return (
    isRecord(value) &&
    WALLET_NUMBER_FIELDS.every((field) => typeof value[field] === 'number') &&
    isRecord(value.status) &&
    isRecord(value.dialStatus)
  );
}

/** The signed-in user's id, from the `me` query the desk layout loads; undefined until it has. */
function signedInUserId(queryClient: QueryClient): string | undefined {
  const me = queryClient.getQueryData<{ user?: { id?: unknown } }>(meQueryKey);
  return typeof me?.user?.id === 'string' ? me.user.id : undefined;
}

/** True when the cache already holds this call further along than `data` (a late delivery). */
function isStale(queryClient: QueryClient, data: CallLike, active: CallLike | null | undefined) {
  const cached = queryClient.getQueryData<CallLike>(callKey(data.id));
  const known = Math.max(
    cached ? callStateRank(cached.state) : -1,
    active?.id === data.id ? callStateRank(active.state) : -1,
  );
  return callStateRank(data.state) < known;
}

/** The call in progress and each call read by its id, but not the lists or the pre-call checks. */
const callRecords: QueryFilters = {
  queryKey: callsRoot,
  predicate: (query) => query.queryKey.length === activeCallKey.length,
};

/**
 * Drops any read of these calls still on its way. Always invalidate the same calls next, or the
 * dropped read is never made. Its answer may be from before the call rang, moved or ended, and
 * invalidating alone would keep it: React Query restarts a running read only when the query already
 * has data, which a first read does not.
 */
function dropReads(queryClient: QueryClient, calls: QueryFilters): void {
  void queryClient.cancelQueries(calls);
}

/**
 * After a write: a read still on its way would put its older answer over it, so ask again instead.
 * The query has data by now, so invalidating restarts the read (cancelling would undo the write).
 */
function restartRead(queryClient: QueryClient, queryKey: QueryKey): void {
  if (queryClient.isFetching({ queryKey }) > 0) void queryClient.invalidateQueries({ queryKey });
}

function applyCall(queryClient: QueryClient, data: unknown): void {
  if (!isCall(data)) {
    dropReads(queryClient, callRecords);
    void queryClient.invalidateQueries({ queryKey: callsRoot });
    return;
  }
  const active = queryClient.getQueryData<CallLike | null>(activeCallKey);
  // Every member of the workspace hears every call. Another member's call only refreshes the
  // lists; while we do not know who is signed in, the call is asked of the server instead.
  // A call of mine that someone else took (they answered it first) is asked again too, so its
  // incoming dialog stops ringing here.
  const me = signedInUserId(queryClient);
  if (data.userId !== me) {
    if (me === undefined || active?.id === data.id) {
      for (const queryKey of [activeCallKey, callKey(data.id)]) {
        dropReads(queryClient, { queryKey });
        void queryClient.invalidateQueries({ queryKey });
      }
    }
    void queryClient.invalidateQueries({ queryKey: callsListRoot });
    return;
  }
  // Events can arrive out of order: never move a call back to an earlier state.
  if (isStale(queryClient, data, active)) return;
  if (isEndedCallState(data.state)) {
    // Another call ending must not clear the one in progress.
    if (!active || active.id === data.id) queryClient.setQueryData(activeCallKey, null);
  } else {
    queryClient.setQueryData(activeCallKey, data);
  }
  restartRead(queryClient, activeCallKey);
  queryClient.setQueryData(callKey(data.id), data);
  restartRead(queryClient, callKey(data.id));
  void queryClient.invalidateQueries({ queryKey: callsListRoot });
}

/** The fields the thread renders; anything less refetches the thread instead. */
function isMessage(value: unknown): value is Message {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.conversationId === 'string' &&
    typeof value.status === 'string' &&
    typeof value.occurredAt === 'string' &&
    Array.isArray(value.attachments) &&
    Array.isArray(value.reactions)
  );
}

/** A changed message lands in its thread's cache at once: new, status, file stored, reaction. */
function applyMessage(queryClient: QueryClient, data: unknown): void {
  if (!isRecord(data) || typeof data.conversationId !== 'string') return;
  const { conversationId } = data;
  if (isMessage(data.message)) {
    const message = data.message;
    queryClient.setQueryData<ThreadData>(threadKey(conversationId), (cached) =>
      upsertThreadMessage(cached, message),
    );
  } else {
    void queryClient.invalidateQueries({ queryKey: threadKey(conversationId) });
  }
}

/** A conversation's summary changed (preview, unread, window): refetch the list and its detail. */
function applyConversation(queryClient: QueryClient, data: unknown): void {
  void queryClient.invalidateQueries({ queryKey: conversationsRoot });
  if (isRecord(data) && typeof data.conversationId === 'string') {
    void queryClient.invalidateQueries({ queryKey: conversationKey(data.conversationId) });
  }
}

/** After a reconnect, the inbox may have missed frames: read it again once. */
function refreshInbox(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: conversationsRoot });
  void queryClient.invalidateQueries({ queryKey: ['conversation'] });
  void queryClient.invalidateQueries({ queryKey: ['thread'] });
  void queryClient.invalidateQueries({ queryKey: channelsKey });
}

function apply(queryClient: QueryClient, message: unknown): void {
  if (!isRecord(message)) return;
  const { type, data } = message;
  if (type === 'message.updated') {
    applyMessage(queryClient, data);
  } else if (type === 'conversation.updated') {
    applyConversation(queryClient, data);
  } else if (type === 'channels.updated') {
    void queryClient.invalidateQueries({ queryKey: channelsKey });
    void queryClient.invalidateQueries({ queryKey: sendersKey });
    void queryClient.invalidateQueries({ queryKey: ['conversation'] });
  } else if (type === 'call.updated') {
    applyCall(queryClient, data);
  } else if (type === 'wallet.updated') {
    if (isWallet(data)) queryClient.setQueryData(walletKey, data);
    else void queryClient.invalidateQueries({ queryKey: walletKey });
  } else if (type === 'voicemail.created') {
    void queryClient.invalidateQueries({ queryKey: voicemailsKey });
  } else if (isExtensionType(type)) {
    tellExtensions({ type, data, queryClient });
  }
}

/** The web app has no logger, so a failure is rethrown outside the socket handler to surface. */
function surface(error: unknown): void {
  queueMicrotask(() => {
    throw error;
  });
}

export interface StartRealtimeOptions {
  url: string;
  queryClient: QueryClient;
  WebSocketCtor: typeof WebSocket;
  onStatus: (status: RealtimeStatus) => void;
}

/**
 * Keeps one realtime socket alive and writes what it hears into the query cache. Reconnects with
 * backoff (1, 2, 4 ... 30 seconds) and refetches calls, wallet, voicemails and the inbox after a
 * reconnect, since events may have been missed. Returns a function that stops it.
 *
 * The page's first reads usually answer before the socket opens, and a frame sent in between never
 * arrives. So the first open refetches the call in progress and the call on screen: a call that
 * started ringing in that gap would otherwise never ring here, and one that ended in it would stay
 * on screen, since nothing polls once the socket is open. The other caches are not read twice on
 * every page load for that gap. A first open that only came after failed attempts may have missed
 * seconds of frames, so it refetches everything, as a reconnect does.
 */
export function startRealtime(options: StartRealtimeOptions): () => void {
  const { url, queryClient, WebSocketCtor, onStatus } = options;
  let socket: WebSocket | null = null;
  let stopped = false;
  /** A socket closed since the last open (or before the first): frames may have been missed. */
  let missedFrames = false;
  let backoff = BACKOFF_START_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const stopPing = () => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
  };

  const connect = () => {
    onStatus('connecting');
    const ws = new WebSocketCtor(url);
    socket = ws;
    ws.onopen = () => {
      if (stopped) return;
      backoff = BACKOFF_START_MS;
      onStatus('open');
      dropReads(queryClient, callRecords);
      if (missedFrames) {
        void queryClient.invalidateQueries({ queryKey: callsRoot });
        void queryClient.invalidateQueries({ queryKey: walletKey });
        void queryClient.invalidateQueries({ queryKey: voicemailsKey });
        refreshInbox(queryClient);
        tellExtensions({ type: 'reconnected', queryClient });
      } else {
        void queryClient.invalidateQueries(callRecords);
      }
      missedFrames = false;
      stopPing();
      pingTimer = setInterval(() => ws.send('ping'), PING_INTERVAL_MS);
    };
    ws.onmessage = (event) => {
      if (stopped || typeof event.data !== 'string') return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        // `pong` and any frame that is not JSON carry nothing to apply.
        return;
      }
      try {
        apply(queryClient, message);
      } catch (error) {
        surface(error);
      }
    };
    ws.onclose = (event) => {
      stopPing();
      if (socket === ws) socket = null;
      missedFrames = true;
      onStatus('closed');
      if (stopped) return;
      const action = closeAction(event.code);
      // The user's membership of this workspace ended: never reconnect here.
      if (action === 'leave') {
        stopped = true;
        void leaveEndedWorkspace();
        return;
      }
      // Access to this workspace is paused: stay, never reconnect (the API refuses the socket), and
      // read again so every panel gets the API's answer and the edition's notice can explain it.
      if (action === 'stop') {
        stopped = true;
        // The browser's voice line would still ring and answer on the workspace's login: drop it.
        // The page reloads when access comes back, which brings the line up again.
        notifyVoiceDisconnected();
        for (const listener of pauseStopListeners) listener();
        void queryClient.invalidateQueries();
        return;
      }
      retryTimer = setTimeout(reconnect, backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    };
  };

  const reconnect = () => {
    retryTimer = null;
    if (stopped) return;
    if (holds.size > 0) {
      retryTimer = setTimeout(reconnect, BACKOFF_MAX_MS);
      return;
    }
    connect();
  };

  connect();

  return () => {
    stopped = true;
    stopPing();
    if (retryTimer) clearTimeout(retryTimer);
    const ws = socket;
    socket = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    }
    onStatus('closed');
  };
}

export interface UseRealtimeOptions {
  WebSocketCtor?: typeof WebSocket | undefined;
  queryClient?: QueryClient | undefined;
}

/** Opens the realtime socket for as long as the component is mounted. */
export function useRealtime(options: UseRealtimeOptions = {}): { status: RealtimeStatus } {
  const contextClient = useQueryClient();
  const queryClient = options.queryClient ?? contextClient;
  const WebSocketCtor = options.WebSocketCtor ?? globalThis.WebSocket;
  const [status, setStatus] = useState<RealtimeStatus>('connecting');

  useEffect(() => {
    return startRealtime({
      url: realtimeUrl(window.location),
      queryClient,
      WebSocketCtor,
      onStatus: (next) => {
        setStatus(next);
        // Shared with the Inbox, which polls only while the socket is not open.
        setRealtimeStatus(next);
      },
    });
  }, [queryClient, WebSocketCtor]);

  return { status };
}
