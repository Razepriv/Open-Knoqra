// @vitest-environment jsdom
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../../lib/api';
import { isCallInProgress, isCallRinging } from '../../lib/call-in-progress';
import { activeCallKey, type Call, callKey } from '../../lib/calls';
import type { VoiceProvider } from '../../lib/voice';
import { disconnectVoiceOptions, voiceStatusKey } from '../../lib/voice-connection';
import type {
  CallSessionValue,
  CallSessionProvider as Provider,
  useCallSession as UseCallSession,
} from './call-session';

interface StubClient {
  provider: VoiceProvider;
  connect: ReturnType<typeof vi.fn>;
  dial: ReturnType<typeof vi.fn>;
  answer: ReturnType<typeof vi.fn>;
  hangup: ReturnType<typeof vi.fn>;
  setMuted: ReturnType<typeof vi.fn>;
  sendDigits: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

const voice = vi.hoisted(() => ({
  clients: [] as StubClient[],
  options: [] as { telnyx?: { onCallEnded?: (callId: string) => void; onLineLost?: () => void } }[],
  /**
   * Plivo's SDK hands every client in a page one shared instance: any client's login logs it in,
   * and any client's logout logs it out for all of them.
   */
  plivo: { loggedIn: false },
}));
const startCall = vi.hoisted(() => vi.fn());
const answerCall = vi.hoisted(() => vi.fn());
const cancelCall = vi.hoisted(() => vi.fn());

vi.mock('../../lib/voice', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/voice')>();
  return {
    ...actual,
    createVoiceClient: (provider: VoiceProvider, options: (typeof voice.options)[number] = {}) => {
      voice.options.push(options);
      const shared = provider === 'plivo' ? voice.plivo : null;
      const client: StubClient = {
        provider,
        connect: vi.fn(async () => {
          if (shared) shared.loggedIn = true;
        }),
        dial: vi.fn(async () => {
          if (shared && !shared.loggedIn) throw new actual.VoiceError('dial_failed');
        }),
        answer: vi.fn(),
        hangup: vi.fn().mockResolvedValue(undefined),
        setMuted: vi.fn(),
        sendDigits: vi.fn(),
        disconnect: vi.fn(() => {
          if (shared) shared.loggedIn = false;
        }),
      };
      voice.clients.push(client);
      return client;
    },
  };
});

vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  useStartCall: () => ({ mutateAsync: startCall }),
  useCancelCall: () => ({ mutateAsync: cancelCall }),
  useAnswerCall: () => ({ mutateAsync: answerCall }),
}));

type DeleteResult = Awaited<ReturnType<typeof api.DELETE>>;

const CALL_ID = 'call_1';
function ok<T>(data: T) {
  return { data: { data }, response: { status: 200 } };
}
const callIn = (state: string): Call =>
  ({ id: CALL_ID, direction: 'outbound', state, outcome: null }) as unknown as Call;

let CallSessionProvider: typeof Provider;
let useCallSession: typeof UseCallSession;
let session: CallSessionValue;
let callState: string;
/** The call `/calls/active` reports: one in progress on another device or tab. */
let activeCall: Call | null;
let tokens: number;
let statusFetches: number;
/** The provider `/voice/status` names, and the one the next token is for. */
let statusProvider: VoiceProvider | 'none';
let tokenProvider: VoiceProvider;
/** When set, the next token request waits for this promise before it answers. */
let tokenGate: Promise<void> | null;
/** When set, token requests answer with this failure. */
let tokenFailure: { status: number; code: string } | null;

// The first import of the session (the UI kit, the voice clients) is slow under jsdom.
beforeAll(async () => {
  ({ CallSessionProvider, useCallSession } = await import('./call-session'));
}, 60_000);

beforeEach(() => {
  voice.clients.length = 0;
  voice.options.length = 0;
  voice.plivo.loggedIn = false;
  activeCall = null;
  answerCall.mockReset();
  cancelCall.mockReset().mockResolvedValue(undefined);
  tokens = 0;
  statusFetches = 0;
  statusProvider = 'fake';
  tokenProvider = 'fake';
  tokenGate = null;
  tokenFailure = null;
  callState = 'completed';
  startCall.mockReset().mockResolvedValue({
    call: callIn('initiated'),
    dial: { to: '+12025550123', from: '+12025550100', clientState: 'cs' },
  });
  vi.spyOn(api, 'GET').mockImplementation((async (path: string) => {
    if (path === '/api/v1/voice/status') {
      statusFetches += 1;
      return ok({ provider: statusProvider, connected: false, last4: null, paused: false });
    }
    if (path === '/api/v1/calls/active') {
      return { data: { data: activeCall }, response: { status: 200 } };
    }
    return ok(callIn(callState));
  }) as unknown as typeof api.GET);
  vi.spyOn(api, 'POST').mockImplementation((async () => {
    tokens += 1;
    const gate = tokenGate;
    tokenGate = null;
    if (gate) await gate;
    if (tokenFailure) {
      return {
        error: { error: { code: tokenFailure.code, message: 'refused' } },
        response: { status: tokenFailure.status },
      };
    }
    return ok({
      provider: tokenProvider,
      token: `token-${tokens}`,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
  }) as unknown as typeof api.POST);
  vi.spyOn(api, 'DELETE').mockResolvedValue({
    response: { status: 204 },
  } as unknown as DeleteResult);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Probe() {
  session = useCallSession();
  return null;
}

function renderSession(): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CallSessionProvider realtimeStatus="open">
        <Probe />
      </CallSessionProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

async function dial() {
  await act(async () => {
    await session.dial({ to: '+12025550123', reviewConfirmed: true });
  });
}

async function disconnectTelnyx(queryClient: QueryClient) {
  await act(async () => {
    await new MutationObserver(queryClient, disconnectVoiceOptions(queryClient)).mutate();
  });
}

/** Disconnect Telnyx in Settings, and wait for the voice status to say so. */
async function disconnectTelnyxFully(queryClient: QueryClient) {
  statusProvider = 'none';
  await disconnectTelnyx(queryClient);
  await waitFor(() =>
    expect(queryClient.getQueryData(voiceStatusKey)).toMatchObject({ provider: 'none' }),
  );
}

/** Telnyx is connected again in Settings: the status names it once more. */
function reconnectTelnyx(queryClient: QueryClient) {
  statusProvider = 'telnyx';
  act(() => {
    queryClient.setQueryData(voiceStatusKey, {
      provider: 'telnyx',
      connected: true,
      last4: 'abcd',
      paused: false,
    });
  });
}

/** Lets pending effects, timers and requests run: a line that should not be built would be by now. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

/** Whether line `before` was dropped before line `after` logged in. */
function droppedBeforeLogin(before: number, after: number): boolean {
  const dropped = voice.clients[before]?.disconnect.mock.invocationCallOrder[0];
  const loggedIn = voice.clients[after]?.connect.mock.invocationCallOrder[0];
  return dropped !== undefined && loggedIn !== undefined && dropped < loggedIn;
}

/** A Telnyx line up as the desk loads, and a call dialed on it that the far end answered. */
async function liveTelnyxCall(): Promise<QueryClient> {
  callState = 'answered';
  statusProvider = 'telnyx';
  tokenProvider = 'telnyx';
  const queryClient = renderSession();
  await waitFor(() => expect(voice.clients).toHaveLength(1));
  await dial();
  await waitFor(() => expect(session.current?.state).toBe('answered'));
  return queryClient;
}

describe('a call running on another device or tab', () => {
  it('is never shown as muted, and Hang up touches no line here', async () => {
    callState = 'answered';
    activeCall = callIn('answered');
    statusProvider = 'telnyx';
    tokenProvider = 'telnyx';
    renderSession();
    await waitFor(() => expect(session.current?.state).toBe('answered'));
    expect(session.elsewhere).toBe(true);
    act(() => session.mute.toggle());
    act(() => session.sendDigits('5'));
    expect(session.mute.muted).toBe(false);
    await act(() => session.hangup());
    expect(cancelCall).not.toHaveBeenCalled();
    for (const client of voice.clients) {
      expect(client.setMuted).not.toHaveBeenCalled();
      expect(client.sendDigits).not.toHaveBeenCalled();
      expect(client.hangup).not.toHaveBeenCalled();
    }
  });

  it('is canceled through the server while nobody has answered', async () => {
    callState = 'ringing';
    activeCall = callIn('ringing');
    renderSession();
    await waitFor(() => expect(session.current?.state).toBe('ringing'));
    await act(() => session.hangup());
    expect(cancelCall).toHaveBeenCalledWith(CALL_ID);
  });

  it('a call dialed here is not elsewhere, and Mute reaches its line', async () => {
    await liveTelnyxCall();
    expect(session.elsewhere).toBe(false);
    act(() => session.mute.toggle());
    expect(session.mute.muted).toBe(true);
    expect(voice.clients[0]?.setMuted).toHaveBeenCalledWith(true);
  });
});

describe('a line lost during a call', () => {
  it('is replaced once the call has ended, never during it', async () => {
    const queryClient = await liveTelnyxCall();
    act(() => voice.options[0]?.telnyx?.onLineLost?.());
    expect(session.line).toEqual({ status: 'offline', reason: 'unavailable' });
    await settle();
    expect(voice.clients).toHaveLength(1);
    act(() => {
      queryClient.setQueryData(callKey(CALL_ID), callIn('completed'));
    });
    await waitFor(() => expect(voice.clients).toHaveLength(2));
    await waitFor(() => expect(session.line).toEqual({ status: 'ready' }));
    expect(droppedBeforeLogin(0, 1)).toBe(true);
  });
});

describe('the call session after Disconnect Telnyx', () => {
  it('drops the voice client, and the next dial mints a fresh token', async () => {
    const queryClient = renderSession();
    await dial();
    expect(voice.clients).toHaveLength(1);
    await waitFor(() => expect(session.current?.state).toBe('completed'));

    await disconnectTelnyx(queryClient);
    expect(voice.clients[0]?.disconnect).toHaveBeenCalledTimes(1);

    await dial();
    expect(tokens).toBe(2);
    expect(voice.clients).toHaveLength(2);
    expect(voice.clients[1]?.disconnect).not.toHaveBeenCalled();
  });

  it('keeps the line of a call in progress, and drops it once that call ends', async () => {
    callState = 'answered';
    const queryClient = renderSession();
    await dial();
    await waitFor(() => expect(session.current?.state).toBe('answered'));

    await disconnectTelnyx(queryClient);
    expect(voice.clients[0]?.disconnect).not.toHaveBeenCalled();

    act(() => {
      queryClient.setQueryData(callKey(CALL_ID), callIn('completed'));
    });
    await waitFor(() => expect(voice.clients[0]?.disconnect).toHaveBeenCalledTimes(1));

    await dial();
    expect(tokens).toBe(2);
  });

  it('keeps that line when Telnyx is connected again during the call, and brings the new line up once the call ends', async () => {
    const queryClient = await liveTelnyxCall();
    expect(voice.clients[0]?.dial).toHaveBeenCalledTimes(1);

    await disconnectTelnyxFully(queryClient);
    // Connected again in Settings while the call runs: no second line while the call is live.
    reconnectTelnyx(queryClient);
    await settle();
    expect(tokens).toBe(1);
    expect(voice.clients).toHaveLength(1);
    expect(voice.clients[0]?.disconnect).not.toHaveBeenCalled();

    // The call ends: its line goes, then the new line comes up.
    act(() => {
      queryClient.setQueryData(callKey(CALL_ID), callIn('completed'));
    });
    await waitFor(() => expect(voice.clients).toHaveLength(2));
    expect(voice.clients[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(droppedBeforeLogin(0, 1)).toBe(true);

    await dial();
    expect(tokens).toBe(2);
    expect(voice.clients[1]?.dial).toHaveBeenCalledTimes(1);
    expect(voice.clients[1]?.disconnect).not.toHaveBeenCalled();
  });

  it("sends Mute, the keypad and Hang up to the call's own line after Telnyx is disconnected during it", async () => {
    const queryClient = await liveTelnyxCall();
    await disconnectTelnyxFully(queryClient);
    reconnectTelnyx(queryClient);
    await settle();

    act(() => session.mute.toggle());
    act(() => session.sendDigits('5'));
    await act(async () => {
      await session.hangup();
    });
    const line = voice.clients[0];
    expect(line?.setMuted).toHaveBeenCalledWith(true);
    expect(line?.sendDigits).toHaveBeenCalledWith('5');
    expect(line?.hangup).toHaveBeenCalledWith(CALL_ID);
    expect(voice.clients).toHaveLength(1);
  });
});

describe('the call session when a token runs out during a call', () => {
  // Tokens here last 10 minutes, as long as the line is kept fresh.
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A call live on a Telnyx line, ten minutes on: the line's token has run out. */
  async function pastTheToken(): Promise<QueryClient> {
    const queryClient = await liveTelnyxCall();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    return queryClient;
  }

  it('keeps the line until the call ends, and then brings a fresh line up', async () => {
    const queryClient = await pastTheToken();
    // No second line while the call is live: it could take the call over.
    expect(tokens).toBe(1);
    expect(voice.clients).toHaveLength(1);

    act(() => {
      queryClient.setQueryData(callKey(CALL_ID), callIn('completed'));
    });
    await waitFor(() => expect(voice.clients).toHaveLength(2));
    expect(tokens).toBe(2);
    expect(voice.clients[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(droppedBeforeLogin(0, 1)).toBe(true);
    expect(voice.clients[1]?.disconnect).not.toHaveBeenCalled();
  });

  it('refuses to answer another call meanwhile, and builds no line for it', async () => {
    await pastTheToken();
    let failure: unknown = null;
    await act(async () => {
      failure = await session.answer('call_2');
    });
    expect(failure).toMatchObject({ code: 'call_in_progress' });
    expect(answerCall).not.toHaveBeenCalled();
    expect(tokens).toBe(1);
    expect(voice.clients).toHaveLength(1);
  });
});

describe('the call session on Plivo, whose SDK is one shared instance per page', () => {
  it('keeps one line through a call that outlives its token, so the next call still dials', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      callState = 'answered';
      statusProvider = 'plivo';
      tokenProvider = 'plivo';
      const queryClient = renderSession();
      await waitFor(() => expect(voice.plivo.loggedIn).toBe(true));
      await dial();
      await waitFor(() => expect(session.current?.state).toBe('answered'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });

      act(() => {
        queryClient.setQueryData(callKey(CALL_ID), callIn('completed'));
      });
      // The old line logs the shared instance out, then the new one logs it in again.
      await waitFor(() => expect(voice.clients).toHaveLength(2));
      await waitFor(() => expect(voice.plivo.loggedIn).toBe(true));
      expect(droppedBeforeLogin(0, 1)).toBe(true);

      await dial();
      expect(session.error).toBeNull();
      expect(voice.clients[1]?.dial).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the call session while its line comes up', () => {
  it('builds one line when the keep-up and a dial need it at once', async () => {
    statusProvider = 'telnyx';
    tokenProvider = 'telnyx';
    let release: () => void = () => undefined;
    tokenGate = new Promise((resolve) => {
      release = resolve;
    });
    renderSession();
    // The keep-up is still minting the line when the user presses Call.
    await waitFor(() => expect(tokens).toBe(1));
    let dialed: Promise<void> = Promise.resolve();
    act(() => {
      dialed = session.dial({ to: '+12025550123', reviewConfirmed: true });
    });
    await act(async () => {
      release();
      await dialed;
    });
    expect(tokens).toBe(1);
    expect(voice.clients).toHaveLength(1);
    expect(voice.clients[0]?.dial).toHaveBeenCalledTimes(1);
    expect(session.error).toBeNull();
  });
});

describe('the call session when the voice status changes', () => {
  it('drops the client when the provider changes, and keeps it when it does not', async () => {
    const queryClient = renderSession();
    await waitFor(() => expect(queryClient.getQueryData(voiceStatusKey)).toBeDefined());
    await dial();
    await waitFor(() => expect(session.current?.state).toBe('completed'));

    act(() => {
      queryClient.setQueryData(voiceStatusKey, {
        provider: 'fake',
        connected: true,
        last4: 'abcd',
      });
    });
    expect(voice.clients[0]?.disconnect).not.toHaveBeenCalled();

    act(() => {
      queryClient.setQueryData(voiceStatusKey, { provider: 'none', connected: false, last4: null });
    });
    await waitFor(() => expect(voice.clients[0]?.disconnect).toHaveBeenCalledTimes(1));
  });
});

describe('the call session while a token is being minted', () => {
  it('throws away a line minted across a disconnect, and the next dial mints again', async () => {
    const queryClient = renderSession();
    let release: () => void = () => undefined;
    tokenGate = new Promise((resolve) => {
      release = resolve;
    });
    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = session.dial({ to: '+12025550123', reviewConfirmed: true });
    });
    await waitFor(() => expect(tokens).toBe(1));

    await disconnectTelnyx(queryClient);
    await act(async () => {
      release();
      await first;
    });
    expect(voice.clients).toHaveLength(1);
    expect(voice.clients[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(startCall).not.toHaveBeenCalled();
    expect(session.error).not.toBeNull();

    await dial();
    expect(tokens).toBe(2);
    expect(voice.clients).toHaveLength(2);
    expect(voice.clients[1]?.disconnect).not.toHaveBeenCalled();
    expect(voice.clients[1]?.dial).toHaveBeenCalledTimes(1);
  });
});

describe('the call session when the server says calling is not set up', () => {
  it('fetches the voice status again', async () => {
    renderSession();
    await waitFor(() => expect(statusFetches).toBe(1));
    tokenFailure = { status: 409, code: 'voice_not_configured' };
    await dial();
    expect(session.error).not.toBeNull();
    await waitFor(() => expect(statusFetches).toBe(2));
  });

  it('leaves the status alone for other failures', async () => {
    renderSession();
    await waitFor(() => expect(statusFetches).toBe(1));
    tokenFailure = { status: 502, code: 'internal_error' };
    await dial();
    expect(session.error).not.toBeNull();
    expect(statusFetches).toBe(1);
  });
});

describe('the call session and a call guard', () => {
  it('passes the chosen reason to the server', async () => {
    renderSession();
    await act(async () => {
      await session.dial({
        to: '+12025550123',
        reviewConfirmed: true,
        attestation: 'business_line',
      });
    });
    expect(startCall).toHaveBeenCalledWith(
      expect.objectContaining({ reviewConfirmed: true, attestation: 'business_line' }),
    );
  });

  it('asks for a fresh dial check after a refusal, so the dialer shows why', async () => {
    const queryClient = renderSession();
    const refresh = vi.spyOn(queryClient, 'invalidateQueries');
    startCall.mockRejectedValueOnce(new ApiError(422, 'refused', 'daily_call_cap'));
    await dial();
    expect(session.error).toBeInstanceOf(ApiError);
    expect(refresh).toHaveBeenCalledWith({ queryKey: ['calls', 'preflight'] });
  });
});

describe('the call session and a page reload', () => {
  it('marks a call in progress from the dial until the call ends', async () => {
    callState = 'answered';
    let answer: (created: unknown) => void = () => undefined;
    startCall.mockReset().mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const queryClient = renderSession();
    expect(isCallInProgress()).toBe(false);

    let dialed: Promise<void> = Promise.resolve();
    act(() => {
      dialed = session.dial({ to: '+12025550123', reviewConfirmed: true });
    });
    await waitFor(() => expect(isCallInProgress()).toBe(true));
    expect(session.current).toBeNull();

    await act(async () => {
      answer({
        call: callIn('initiated'),
        dial: { to: '+12025550123', from: '+12025550100', clientState: 'cs' },
      });
      await dialed;
    });
    await waitFor(() => expect(session.current?.state).toBe('answered'));
    expect(isCallInProgress()).toBe(true);

    act(() => {
      queryClient.setQueryData(callKey(CALL_ID), callIn('completed'));
    });
    await waitFor(() => expect(isCallInProgress()).toBe(false));
  });

  it('marks a call this tab answered until it ends', async () => {
    callState = 'answered';
    answerCall.mockResolvedValue({ call: callIn('answered'), dial: { clientState: 'cs' } });
    const queryClient = renderSession();
    await act(async () => {
      await session.answer(CALL_ID);
    });
    await waitFor(() => expect(session.current?.state).toBe('answered'));
    expect(isCallInProgress()).toBe(true);

    act(() => {
      queryClient.setQueryData(callKey(CALL_ID), callIn('completed'));
    });
    await waitFor(() => expect(isCallInProgress()).toBe(false));
  });

  it('clears the mark once the line of a connected call ends here, before the server does', async () => {
    // The leg is gone and no cancel follows a connected call: a reload ends nothing.
    callState = 'answered';
    renderSession();
    await dial();
    await waitFor(() => expect(session.current?.state).toBe('answered'));
    expect(isCallInProgress()).toBe(true);
    await act(async () => {
      await session.hangup();
    });
    act(() => voice.options[0]?.telnyx?.onCallEnded?.(CALL_ID));
    await waitFor(() => expect(isCallInProgress()).toBe(false));
    // The server's record has not ended yet.
    expect(session.current?.state).toBe('answered');
  });

  it('keeps the mark after the line ends here, until the server ends the call', async () => {
    // Hung up before anyone answered: the cancel fallback still needs this page (lib/hangup.ts).
    callState = 'ringing';
    const queryClient = renderSession();
    await dial();
    await waitFor(() => expect(session.current?.state).toBe('ringing'));
    await act(async () => {
      await session.hangup();
    });
    act(() => voice.options[0]?.telnyx?.onCallEnded?.(CALL_ID));
    await waitFor(() => expect(session.lineEndedAt).not.toBeNull());
    expect(isCallInProgress()).toBe(true);

    act(() => {
      queryClient.setQueryData(callKey(CALL_ID), callIn('canceled'));
    });
    await waitFor(() => expect(isCallInProgress()).toBe(false));
  });

  it('leaves a call taken over from another device or tab unmarked', async () => {
    callState = 'answered';
    activeCall = callIn('answered');
    renderSession();
    await waitFor(() => expect(session.current?.state).toBe('answered'));
    expect(isCallInProgress()).toBe(false);
  });

  it('marks a call ringing in, which holds off reloads without asking before leaving', async () => {
    activeCall = {
      id: 'call_2',
      direction: 'inbound',
      state: 'ringing',
      outcome: null,
    } as unknown as Call;
    const queryClient = renderSession();
    await waitFor(() => expect(isCallRinging()).toBe(true));
    expect(isCallInProgress()).toBe(false);

    act(() => {
      queryClient.setQueryData(activeCallKey, null);
    });
    await waitFor(() => expect(isCallRinging()).toBe(false));
  });

  it('clears the mark when the session goes away during a call', async () => {
    callState = 'answered';
    renderSession();
    await dial();
    await waitFor(() => expect(isCallInProgress()).toBe(true));
    cleanup();
    expect(isCallInProgress()).toBe(false);
  });
});
