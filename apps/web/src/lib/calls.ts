import type { components } from '@knoqra/api-client';
import { CALL_GUARD_CODES, EMERGENCY_CALL_MESSAGE } from '@knoqra/core';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { ApiError, api, throwIfFailed } from './api';
import { useDebouncedValue } from './use-debounced-value';
import { walletKey } from './wallet';

export type Call = components['schemas']['Call'];
export type CallOutcome = components['schemas']['CallOutcome']['outcome'];
export type CreatedCall = components['schemas']['CreatedCall'];
export type AnsweredCall = components['schemas']['AnsweredCall'];
export type CallPreflight = components['schemas']['CallPreflight'];
export type CallGuard = components['schemas']['CallGuard'];
export type CallAttestation = CallGuard['attestations'][number];
export type Voicemail = components['schemas']['Voicemail'];
export type CallDirectionFilter = 'all' | 'outbound' | 'inbound';
/** The History chips: Missed is the inbound calls nobody answered. */
export type CallFilter = 'all' | 'missed' | 'inbound' | 'outbound';
export const CALL_FILTERS: readonly { value: CallFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'missed', label: 'Missed' },
  { value: 'inbound', label: 'Inbound' },
  { value: 'outbound', label: 'Outbound' },
];

/** The list the server is asked for to fill a chip: Missed reads the inbound calls and filters. */
export function directionFor(filter: CallFilter): CallDirectionFilter {
  return filter === 'missed' ? 'inbound' : filter;
}

export const callsRoot = ['calls'] as const;
export const callsListRoot = ['calls', 'list'] as const;
export const activeCallKey = ['calls', 'active'] as const;
export const callKey = (id: string) => ['calls', id] as const;
export const callsListKey = (direction: CallDirectionFilter) =>
  [...callsListRoot, direction] as const;
export const voicemailsKey = ['voicemails'] as const;
export const preflightRoot = ['calls', 'preflight'] as const;
export const preflightKey = (to: string | undefined, contactId: string | undefined) =>
  [...preflightRoot, to, contactId] as const;

const PREFLIGHT_DEBOUNCE_MS = 250;
/** Call states that end a call (mirrors TERMINAL_CALL_STATES in @knoqra/core). */
const ENDED_STATES = new Set(['completed', 'failed', 'busy', 'no_answer', 'canceled']);

export function isEndedCallState(state: string): boolean {
  return ENDED_STATES.has(state);
}

/** How far along a call is (mirrors the rank in @knoqra/core call-state); terminal states tie. */
const STATE_RANK: Record<string, number> = {
  queued: 0,
  initiating: 1,
  ringing: 2,
  connected: 3,
  ending: 4,
};
const TERMINAL_RANK = 5;

/** A call state's rank; an unknown state ranks below every known one. */
export function callStateRank(state: string): number {
  if (isEndedCallState(state)) return TERMINAL_RANK;
  return STATE_RANK[state] ?? -1;
}

const OUTCOME_LABELS: Record<CallOutcome, string> = {
  connected: 'Connected',
  rescheduled: 'Rescheduled',
  follow_up: 'Follow-up',
  voicemail: 'Voicemail',
  no_answer: 'No answer',
  wrong_number: 'Wrong number',
};

export function outcomeLabel(outcome: CallOutcome): string {
  return OUTCOME_LABELS[outcome];
}

// --- Pure helpers -----------------------------------------------------------------------------

/** Seconds as `m:ss` (minutes are not wrapped into hours). */
export function formatDuration(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.trunc(seconds)) : 0;
  const minutes = Math.trunc(total / 60);
  return `${minutes}:${String(total % 60).padStart(2, '0')}`;
}

const RECENT_STATE_COPY: Record<Call['state'], string> = {
  queued: 'Calling',
  initiating: 'Calling',
  ringing: 'Ringing',
  connected: 'Connected',
  ending: 'Ending',
  completed: 'Completed',
  failed: 'Failed',
  busy: 'Busy',
  no_answer: 'No answer',
  canceled: 'Canceled',
};

/** An inbound call that ended and was never answered: a missed call. */
export function isMissedCall(call: Call): boolean {
  return call.direction === 'inbound' && call.answeredAt === null && isEndedCallState(call.state);
}

/**
 * How a call reads in Recents: `Completed · 2:14` once talked, `Missed` for an inbound call nobody
 * answered (as the contact timeline says), otherwise the state.
 */
export function recentStateCopy(call: Call): string {
  if (isMissedCall(call)) return 'Missed';
  if (call.state === 'completed') return `Completed · ${formatDuration(call.billableSeconds ?? 0)}`;
  return RECENT_STATE_COPY[call.state];
}

/**
 * An ended call of mine can still get an outcome, except a canceled one: that call never really
 * happened. Another member's call is theirs to log (the API refuses it), and so is every call
 * while we do not yet know who is signed in.
 */
export function canLogOutcome(call: Call, meId: string | undefined): boolean {
  return (
    meId !== undefined &&
    call.userId === meId &&
    isEndedCallState(call.state) &&
    call.state !== 'canceled' &&
    call.outcome === null
  );
}

/** Voicemails nobody has listened to yet. */
export function unreadCount(items: readonly { listenedAt: string | null }[] | undefined): number {
  return items?.filter((item) => item.listenedAt === null).length ?? 0;
}

const BLOCKED_COPY: Record<string, string> = {
  do_not_contact: 'Do not contact. Policy, not a task.',
  revoked: 'Call consent was revoked.',
  opted_out: 'This contact opted out of calls.',
};

const SPEND_COPY: Record<string, string> = {
  insufficient_funds: 'Not enough credit for this call. Add credit to continue.',
  stop_cap: 'This call would pass the monthly spend cap.',
  provider_low: 'Your phone provider balance is low. Top it up with your provider to keep calling.',
  provider_exhausted:
    'Your phone provider balance is too low to place a call. Top it up with your provider.',
};

const ERROR_COPY: Record<string, string> = {
  mic_denied: 'Microphone access is blocked. Allow it in your browser settings and try again.',
  mic_unavailable: 'No working microphone was found. Connect one and try again.',
  connect_failed: 'Could not connect to the phone service. Try again in a moment.',
  dial_failed: 'The call could not be placed. Try again in a moment.',
  hangup_failed: 'The call could not be ended. Press Hang up to try again.',
  answer_not_ready: 'This call is still connecting. Press Answer again in a moment, or decline it.',
  voice_not_configured: 'Calling is not set up for this workspace yet.',
  call_blocked: 'This contact cannot be called.',
  needs_review: 'Call consent is unknown. Confirm you may call this number.',
  call_in_progress: 'Another call is in progress. End it before starting a new one.',
  spend_blocked: 'Your spending limits do not allow this call.',
  invalid_state: 'This call can no longer be changed.',
  outcome_exists: 'An outcome is already logged for this call.',
  invalid_phone: 'Enter a full number with country code, like +1 202 555 0123.',
  emergency_not_supported: EMERGENCY_CALL_MESSAGE,
  not_found: 'That call or contact no longer exists.',
  validation_error: 'Some details are not valid. Check them and try again.',
  unauthenticated: 'Your session ended. Sign in again.',
  no_active_org: 'Choose a workspace first.',
  forbidden: 'You do not have access to do that.',
  internal_error: 'Something went wrong on our side. Try again in a moment.',
  rate_limited: 'Too many call attempts. Wait a minute and try again.',
  rate_unavailable:
    "This number can't be called from KNOQRA. Call rates lists the countries you can call.",
  outside_calling_window:
    "It's outside calling hours for this number: 8 a.m. to 8 p.m. their time. Try again later.",
  daily_call_cap: 'This number has had 3 call attempts in the last 24 hours. Try again later.',
  us_call_confirmation_required: 'Choose why you may call this US number, then call again.',
};

const FALLBACK_COPY = 'Something went wrong. Try again in a moment.';

/**
 * The workspace's stored connection may not be used right now (voice status `paused`): calling
 * comes back without anything to set up, so no setup link goes with it.
 */
export const VOICE_PAUSED_COPY =
  'Calling is paused for this workspace right now. There is nothing to set up.';

/** Our own wording for an API or voice error code, so no code or server text reaches the screen. */
export function callErrorCopy(code: string | undefined, reason?: string): string {
  if (code === undefined) return FALLBACK_COPY;
  const byReason =
    code === 'call_blocked' ? BLOCKED_COPY : code === 'spend_blocked' ? SPEND_COPY : undefined;
  const specific = reason === undefined ? undefined : byReason?.[reason];
  return specific ?? ERROR_COPY[code] ?? FALLBACK_COPY;
}

/** The reasons a caller can give for a US call the server asks about, as the dialer says them. */
export const ATTESTATION_LABELS: Record<CallAttestation, string> = {
  recipient_requested: 'The person asked me to call',
  business_line: 'This is a business line',
};

const GUARD_CODES = new Set<string>(CALL_GUARD_CODES);

/** Whether a failed dial was a call guard's refusal (calling hours, the daily cap, a reason). */
export function isGuardRefusal(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && GUARD_CODES.has(code);
}

interface TimeOptions {
  locale?: string;
  timeZone?: string;
}

/** When a refused call may be placed, in the viewer's own time: `Sat 1:00 PM`. */
export function retryTimeCopy(iso: string, options: TimeOptions = {}): string {
  return new Intl.DateTimeFormat(options.locale, {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  })
    .format(new Date(iso))
    .replace(/\s/g, ' ');
}

/** Our own words for a call guard's answer, built from its details, never from its message. */
export function guardCopy(
  guard: CallGuard,
  options: TimeOptions = {},
): { title: string; body: string } {
  const retry = guard.retryAt === null ? null : retryTimeCopy(guard.retryAt, options);
  switch (guard.code) {
    case 'outside_calling_window': {
      const start = guard.windowStart ?? '8:00 a.m.';
      const end = guard.windowEnd ?? '8:00 p.m.';
      const time = guard.recipientLocalTime;
      const said =
        guard.recipientTimeZone === null
          ? `We can't tell this number's time zone, so US calls to it are allowed from ${start} to ${end} Eastern.${time === null ? '' : ` It's ${time} Eastern now.`}`
          : `${time === null ? '' : `It's ${time} for this person. `}US calls are allowed from ${start} to ${end} their time.`;
      return {
        title: 'Outside calling hours',
        body: `${said}${retry === null ? '' : ` You can call from ${retry} your time.`}`,
      };
    }
    case 'daily_call_cap':
      return {
        title: 'Call limit reached for this number',
        body: `This number has had 3 call attempts in the last 24 hours from your workspace, counting ones that did not connect.${retry === null ? '' : ` You can call again from ${retry} your time.`}`,
      };
    case 'us_call_confirmation_required':
      return {
        title: 'Confirm why you may call',
        body: 'This is a US number with no call consent on file. Choose why you may call it. Your answer is saved with the call.',
      };
  }
}

/** The note under the dialer for a spend decision, or null when there is nothing to say. */
export function spendNoteCopy(outcome: string, reason: string): string | null {
  if (outcome === 'ok') return null;
  if (reason === 'provider_low' || reason === 'provider_exhausted')
    return SPEND_COPY[reason] ?? null;
  if (outcome !== 'stop') return "You're near this month's spend cap";
  return reason === 'insufficient_funds'
    ? 'Balance too low to hold a call.'
    : 'Spend cap reached. Raise it in the wallet to call.';
}

export type CallCutOffReason = NonNullable<Call['cutOff']>['reason'];

const CUT_OFF_WARNING: Record<CallCutOffReason, string> = {
  insufficient_funds: 'Out of credit. This call will end soon. Add credit to keep talking.',
  stop_cap:
    'Monthly spend cap reached. This call will end soon. An owner or admin can raise the cap in the wallet.',
  paid_time_over: 'This call will end soon: no more minutes could be held for it.',
};

const CUT_OFF_ENDED: Record<CallCutOffReason, string> = {
  insufficient_funds: 'Call ended: out of credit',
  stop_cap: 'Call ended: monthly spend cap reached',
  paid_time_over: 'Call ended: no more minutes could be held',
};

/** The warning on a live call the server will end because no more minutes could be held. */
export function cutOffWarningCopy(reason: CallCutOffReason): string {
  return CUT_OFF_WARNING[reason];
}

/** How a call KNOQRA ended for lack of credit ended, or null for any other call. */
export function cutOffEndedCopy(
  call: Pick<Call, 'hangupCause' | 'cutOff' | 'state'>,
): string | null {
  if (!isEndedCallState(call.state) || call.hangupCause !== 'cut_off' || !call.cutOff) return null;
  return CUT_OFF_ENDED[call.cutOff.reason];
}

/** Whole seconds until a live call's cut-off, never below 0; null when none is planned. */
export function secondsUntilCutOff(call: Pick<Call, 'cutOff' | 'state'>, now: Date): number | null {
  if (!call.cutOff || isEndedCallState(call.state)) return null;
  const ms = Date.parse(call.cutOff.at) - now.getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 1000)) : null;
}

/**
 * The server's own words for a refusal (`forbidden`), since only the server knows why (a paused
 * workspace, say), and `fallback` for any other failure.
 */
export function refusalMessage(error: unknown, fallback: string): string {
  const refused = error instanceof ApiError && error.code === 'forbidden';
  return refused && error.message ? error.message : fallback;
}

/** The copy for whatever a call mutation threw (ApiError and VoiceError both carry a `code`). */
export function callErrorMessage(error: unknown, reason?: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return refusalMessage(error, callErrorCopy(typeof code === 'string' ? code : undefined, reason));
}

// --- Queries ----------------------------------------------------------------------------------

interface NullableResult<T> {
  data?: { data?: T | null } | undefined;
  error?: { error?: { message?: string; code?: string } | null } | undefined;
  response: { status: number };
}

/** Like throwIfFailed, but a successful `{ data: null }` is a value, not a failure. */
function unwrapNullable<T>(result: NullableResult<T>, fallback: string): T | null {
  if (result.data && result.data.data !== undefined) return result.data.data;
  throw new ApiError(
    result.response.status,
    result.error?.error?.message ?? fallback,
    result.error?.error?.code,
  );
}

/** What dialing this number or contact would do now; waits 250 ms after the last keystroke. */
export function usePreflight({ to, contactId }: { to?: string; contactId?: string }) {
  const debouncedTo = useDebouncedValue(to?.trim() || undefined, PREFLIGHT_DEBOUNCE_MS);
  const debouncedContact = useDebouncedValue(contactId || undefined, PREFLIGHT_DEBOUNCE_MS);
  const enabled = debouncedTo !== undefined || debouncedContact !== undefined;
  const query = useQuery({
    queryKey: preflightKey(debouncedTo, debouncedContact),
    queryFn: async ({ signal }) =>
      throwIfFailed(
        await api.GET('/api/v1/calls/preflight', {
          params: {
            query: {
              ...(debouncedTo === undefined ? {} : { to: debouncedTo }),
              ...(debouncedContact === undefined ? {} : { contactId: debouncedContact }),
            },
          },
          signal,
        }),
        'Could not check this call.',
      ),
    enabled,
    // Keep the last answer while typing, but never show one for an empty input.
    placeholderData: enabled ? keepPreviousData : undefined,
    retry: false,
  });
  // The debounce lags the input, so a cleared input must hide the last answer at once.
  const inputEmpty = !to?.trim() && !contactId;
  return inputEmpty ? { ...query, data: undefined } : query;
}

/** The signed-in user's call in progress, or null. Kept fresh by `useRealtime`. */
export function useActiveCall() {
  return useQuery({
    queryKey: activeCallKey,
    queryFn: async ({ signal }) =>
      unwrapNullable(
        await api.GET('/api/v1/calls/active', { signal }),
        'Could not load your call.',
      ),
  });
}

/**
 * The workspace's inbound calls that still ring and that nobody else answered, newest first. Every
 * member's line rings for them, but a record names one member until someone answers, so the line
 * looks them up here before it answers, and picks its own with `pickRingingCall`.
 */
export async function fetchRingingCalls(): Promise<Call[]> {
  const result = await api.GET('/api/v1/calls/ringing');
  if (result.data) return result.data.data;
  throw new ApiError(
    result.response.status,
    result.error?.error?.message ?? 'Could not load the ringing calls.',
    result.error?.error?.code,
  );
}

const lastDigits = (n: string) => n.replace(/\D/g, '').slice(-10);

/**
 * Whether a ringing line's invite can be the call `record` describes: the same caller, or the
 * number that was dialed (a ring that can't show the caller shows that), whenever both show a
 * number. A blank or hidden number can't be told apart, so it never rules a record out.
 */
export function inviteMatchesCall(inviteFrom: string, record: Pick<Call, 'fromE164' | 'toE164'>) {
  const ring = lastDigits(inviteFrom);
  const caller = lastDigits(record.fromE164);
  if (ring.length < 7 || caller.length < 7) return true;
  return ring === caller || ring === lastDigits(record.toE164);
}

/**
 * The call a line's invite rings for, among the workspace's ringing calls (two can ring at once):
 * first one whose caller is the ring's own (both hidden counts), else the newest that can be it.
 */
export function pickRingingCall<T extends Pick<Call, 'fromE164' | 'toE164'>>(
  inviteFrom: string,
  calls: readonly T[],
): T | null {
  const ring = lastDigits(inviteFrom);
  const shown = (n: string) => lastDigits(n).length >= 7;
  const own = calls.find((c) =>
    shown(inviteFrom) ? lastDigits(c.fromE164) === ring : !shown(c.fromE164),
  );
  return own ?? calls.find((c) => inviteMatchesCall(inviteFrom, c)) ?? null;
}

export function useCalls(direction: CallDirectionFilter) {
  return useInfiniteQuery({
    queryKey: callsListKey(direction),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      throwIfFailed(
        await api.GET('/api/v1/calls', {
          params: { query: { direction, ...(pageParam ? { cursor: pageParam } : {}) } },
          signal,
        }),
        'Could not load calls.',
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

export function useCall(id: string | undefined) {
  return useQuery({
    queryKey: callKey(id ?? ''),
    queryFn: async ({ signal }) =>
      throwIfFailed(
        await api.GET('/api/v1/calls/{id}', { params: { path: { id: id ?? '' } }, signal }),
        'Could not load this call.',
      ),
    enabled: Boolean(id),
    retry: (count, error) => (error as { status?: number }).status !== 404 && count < 1,
  });
}

export function useVoicemails() {
  return useQuery({
    queryKey: voicemailsKey,
    queryFn: async ({ signal }) =>
      throwIfFailed(await api.GET('/api/v1/voicemails', { signal }), 'Could not load voicemails.')
        .items,
  });
}

// --- Mutations --------------------------------------------------------------------------------

export interface StartCallInput {
  to?: string;
  contactId?: string;
  reviewConfirmed?: boolean;
  /** The caller's reason for a US call without call consent, when the dial check asked for one. */
  attestation?: CallAttestation;
  /** The power dialer item this call is for: the server binds the call to it. */
  dialItemId?: string;
  /** Reuse the same key to retry one dial attempt safely; a fresh one is made when omitted. */
  idempotencyKey?: string;
}

/** Cache writes shared by the call mutations. */
function useCallCaches() {
  const queryClient = useQueryClient();
  return {
    queryClient,
    /** Writes a call into the single-call and active-call caches. */
    put(call: Call) {
      queryClient.setQueryData(callKey(call.id), call);
      queryClient.setQueryData(activeCallKey, isEndedCallState(call.state) ? null : call);
    },
    refreshLists() {
      void queryClient.invalidateQueries({ queryKey: callsListRoot });
    },
    refreshWallet() {
      void queryClient.invalidateQueries({ queryKey: walletKey });
    },
    refreshTimeline() {
      void queryClient.invalidateQueries({ queryKey: ['timeline'] });
    },
  };
}

export function useStartCall() {
  const caches = useCallCaches();
  return useMutation({
    mutationFn: async (input: StartCallInput): Promise<CreatedCall> =>
      throwIfFailed(
        await api.POST('/api/v1/calls', {
          body: {
            ...(input.to === undefined ? {} : { to: input.to }),
            ...(input.contactId === undefined ? {} : { contactId: input.contactId }),
            ...(input.reviewConfirmed === undefined
              ? {}
              : { reviewConfirmed: input.reviewConfirmed }),
            ...(input.attestation === undefined ? {} : { attestation: input.attestation }),
            ...(input.dialItemId === undefined ? {} : { dialItemId: input.dialItemId }),
            idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
          },
        }),
        'Could not start the call.',
      ),
    onSuccess: ({ call }) => {
      caches.put(call);
      caches.refreshLists();
      caches.refreshWallet();
    },
  });
}

export function useCancelCall() {
  const caches = useCallCaches();
  return useMutation({
    mutationFn: async (id: string): Promise<Call> =>
      throwIfFailed(
        await api.POST('/api/v1/calls/{id}/cancel', { params: { path: { id } } }),
        'Could not cancel the call.',
      ),
    onSuccess: (call) => {
      caches.put(call);
      caches.refreshLists();
      caches.refreshWallet();
    },
  });
}

export function useAnswerCall() {
  const caches = useCallCaches();
  return useMutation({
    mutationFn: async (id: string): Promise<AnsweredCall> =>
      throwIfFailed(
        await api.POST('/api/v1/calls/{id}/answer', { params: { path: { id } } }),
        'Could not answer the call.',
      ),
    onSuccess: ({ call }) => {
      caches.put(call);
      caches.refreshLists();
      caches.refreshWallet();
    },
  });
}

export function useLogOutcome() {
  const caches = useCallCaches();
  return useMutation({
    mutationFn: async (input: { id: string; outcome: CallOutcome; note?: string }): Promise<Call> =>
      throwIfFailed(
        await api.POST('/api/v1/calls/{id}/outcome', {
          params: { path: { id: input.id } },
          body: { outcome: input.outcome, ...(input.note ? { note: input.note } : {}) },
        }),
        'Could not save the outcome.',
      ),
    onSuccess: (call) => {
      caches.queryClient.setQueryData(callKey(call.id), call);
      caches.refreshLists();
      caches.refreshTimeline();
    },
  });
}

export function useMarkListened() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string): Promise<Voicemail> =>
      throwIfFailed(
        await api.POST('/api/v1/voicemails/{id}/listened', { params: { path: { id } } }),
        'Could not update the voicemail.',
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData<Voicemail[] | undefined>(voicemailsKey, (items) =>
        items?.map((item) => (item.id === updated.id ? updated : item)),
      );
      void queryClient.invalidateQueries({ queryKey: voicemailsKey });
    },
  });
}
