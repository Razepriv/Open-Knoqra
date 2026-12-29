// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../../lib/api';
import type { Call } from '../../lib/calls';
import type { RealtimeStatus } from '../../lib/realtime';
import type { IncomingInvite, VoiceProvider } from '../../lib/voice';
import type {
  CallSessionValue,
  CallSessionProvider as Provider,
  useCallSession as UseCallSession,
} from './call-session';

interface LineOptions {
  telnyx?: { onIncoming?: (invite: IncomingInvite) => void; onIncomingEnded?: () => void };
}

const voice = vi.hoisted(() => ({
  line: null as null | {
    answerIncoming: ReturnType<typeof vi.fn>;
    attachCall: ReturnType<typeof vi.fn>;
    declineIncoming: ReturnType<typeof vi.fn>;
    answer: ReturnType<typeof vi.fn>;
  },
  options: null as null | LineOptions,
}));
const answerCall = vi.hoisted(() => vi.fn());

vi.mock('../../lib/voice', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/voice')>();
  return {
    ...actual,
    createVoiceClient: (_provider: VoiceProvider, options: LineOptions = {}) => {
      voice.options = options;
      voice.line = {
        answerIncoming: vi.fn().mockResolvedValue(undefined),
        attachCall: vi.fn(),
        declineIncoming: vi.fn(),
        answer: vi.fn(),
      };
      return {
        connect: vi.fn().mockResolvedValue(undefined),
        dial: vi.fn(),
        answer: voice.line.answer,
        hangup: vi.fn().mockResolvedValue(undefined),
        setMuted: vi.fn(),
        sendDigits: vi.fn(),
        disconnect: vi.fn(),
        hasIncoming: () => true,
        answerIncoming: voice.line.answerIncoming,
        attachCall: voice.line.attachCall,
        declineIncoming: voice.line.declineIncoming,
      };
    },
  };
});

vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  useAnswerCall: () => ({ mutateAsync: answerCall }),
}));

const ringingCall = {
  id: 'call_9',
  direction: 'inbound',
  state: 'ringing',
  fromE164: '+12025550142',
  toE164: '+12025550100',
  outcome: null,
  contact: null,
  answeredAt: null,
} as unknown as Call;

let CallSessionProvider: typeof Provider;
let useCallSession: typeof UseCallSession;
let session: CallSessionValue;
let activeCall: Call | null;
let activeFetches: number;
/** What GET /calls/ringing answers: the workspace's ringing calls, whoever their records name. */
let ringingRows: Call[];

beforeAll(async () => {
  ({ CallSessionProvider, useCallSession } = await import('./call-session'));
}, 60_000);

beforeEach(() => {
  voice.line = null;
  voice.options = null;
  activeCall = null;
  activeFetches = 0;
  ringingRows = [];
  answerCall.mockReset().mockResolvedValue({ call: ringingCall, dial: { clientState: 'cs' } });
  vi.spyOn(api, 'GET').mockImplementation((async (path: string) => {
    if (path === '/api/v1/voice/status') {
      return {
        data: { data: { provider: 'telnyx', connected: true, last4: 'abcd', paused: false } },
        response: { status: 200 },
      };
    }
    if (path === '/api/v1/calls/active') {
      activeFetches += 1;
      return { data: { data: activeCall }, response: { status: 200 } };
    }
    if (path === '/api/v1/calls/ringing') {
      return { data: { data: ringingRows }, response: { status: 200 } };
    }
    return { data: { data: ringingCall }, response: { status: 200 } };
  }) as unknown as typeof api.GET);
  vi.spyOn(api, 'POST').mockResolvedValue({
    data: {
      data: {
        provider: 'telnyx',
        token: 't',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    },
    response: { status: 200 },
  } as unknown as Awaited<ReturnType<typeof api.POST>>);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Probe() {
  session = useCallSession();
  return null;
}

function renderSession(realtime: RealtimeStatus = 'open'): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CallSessionProvider realtimeStatus={realtime}>
        <Probe />
      </CallSessionProvider>
    </QueryClientProvider>,
  );
  return queryClient;
}

async function lineUp() {
  await waitFor(() => expect(voice.options?.telnyx?.onIncoming).toBeTypeOf('function'));
}

describe('the incoming call driven by the phone line', () => {
  it('rings with the caller number as soon as the invite arrives, with no server record', async () => {
    renderSession();
    await lineUp();
    expect(session.incoming).toBeNull();
    const before = activeFetches;
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    expect(session.incoming).toEqual({
      callId: null,
      fromE164: '+12025550142',
      callerName: null,
      contact: null,
      invite: expect.objectContaining({ from: '+12025550142' }),
    });
    // The server is asked for its record of the call at once.
    await waitFor(() => expect(activeFetches).toBeGreaterThan(before));
  });

  it('stops ringing when the invite ends unanswered', async () => {
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    act(() => voice.options?.telnyx?.onIncomingEnded?.());
    expect(session.incoming).toBeNull();
  });

  it('never answers the line before the server: it finds the record, answers it there, then the line', async () => {
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    let result: unknown = 'pending';
    let answering: Promise<unknown> = Promise.resolve();
    act(() => {
      answering = session.answer(null).then((value) => {
        result = value;
      });
    });
    // No record yet: nothing is answered, on the server or on the line.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(answerCall).not.toHaveBeenCalled();
    expect(voice.line?.answerIncoming).not.toHaveBeenCalled();
    // The record turns up, still naming someone else (the member's active call stays empty): the
    // server answers it first (the hold), then the line.
    ringingRows = [ringingCall];
    await act(async () => {
      await answering;
    });
    expect(result).toBeNull();
    expect(answerCall).toHaveBeenCalledWith('call_9');
    expect(voice.line?.answerIncoming).toHaveBeenCalledWith('call_9');
    const serverFirst = answerCall.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const lineAfter = voice.line?.answerIncoming.mock.invocationCallOrder[0] ?? 0;
    expect(serverFirst).toBeLessThan(lineAfter);
    await waitFor(() => expect(session.current?.id).toBe('call_9'));
    expect(session.incoming).toBeNull();
  }, 15_000);

  it('answers the server first even when the record is already known', async () => {
    activeCall = ringingCall;
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    await waitFor(() => expect(session.incoming?.callId).toBe('call_9'));
    await act(async () => {
      await session.answer('call_9');
    });
    const serverFirst = answerCall.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
    const lineAfter = voice.line?.answerIncoming.mock.invocationCallOrder[0] ?? 0;
    expect(serverFirst).toBeLessThan(lineAfter);
  });

  it('does not answer the line when the server refuses the answer, and keeps it ringing', async () => {
    activeCall = ringingCall;
    answerCall.mockRejectedValue(new ApiError(402, 'Not enough credit.', 'spend_blocked'));
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    await waitFor(() => expect(session.incoming?.callId).toBe('call_9'));
    let result: unknown = null;
    await act(async () => {
      result = await session.answer('call_9');
    });
    expect(result).toMatchObject({ code: 'spend_blocked' });
    expect(voice.line?.answerIncoming).not.toHaveBeenCalled();
    expect(voice.line?.declineIncoming).not.toHaveBeenCalled();
    expect(session.incoming?.callId).toBe('call_9');
  });

  it('keeps the call ringing, answered nowhere, when its record never turns up', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '', name: null }));
    let result: unknown = 'pending';
    act(() => {
      void session.answer(null).then((value) => {
        result = value;
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(result).toMatchObject({ code: 'answer_not_ready' });
    expect(answerCall).not.toHaveBeenCalled();
    expect(voice.line?.answerIncoming).not.toHaveBeenCalled();
    expect(session.incoming).toMatchObject({ callId: null, fromE164: '' });
  });

  it('answers nothing when the call is declined while its record is looked for', async () => {
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    let result: unknown = 'pending';
    let answering: Promise<unknown> = Promise.resolve();
    act(() => {
      answering = session.answer(null).then((value) => {
        result = value;
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    act(() => session.declineInvite());
    ringingRows = [ringingCall];
    await act(async () => {
      await answering;
    });
    expect(result).toBeNull();
    expect(answerCall).not.toHaveBeenCalled();
    expect(voice.line?.answerIncoming).not.toHaveBeenCalled();
  }, 15_000);

  it("answers nothing when another call's invite takes the line while the record is looked for", async () => {
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    let result: unknown = 'pending';
    let answering: Promise<unknown> = Promise.resolve();
    act(() => {
      answering = session.answer(null).then((value) => {
        result = value;
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    // A second caller rings: the line's one ringing call is theirs now.
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550177', name: null }));
    ringingRows = [ringingCall];
    await act(async () => {
      await answering;
    });
    expect(result).toBeNull();
    expect(answerCall).not.toHaveBeenCalled();
    expect(voice.line?.answerIncoming).not.toHaveBeenCalled();
  }, 15_000);

  it('answers the call ringing on the line when two calls ring at once', async () => {
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    // A newer call rings for the workspace too, from another caller.
    const newer = { ...ringingCall, id: 'call_10', fromE164: '+12025550177' } as Call;
    ringingRows = [newer, ringingCall];
    let result: unknown = 'pending';
    await act(async () => {
      result = await session.answer(null);
    });
    expect(result).toBeNull();
    expect(answerCall).toHaveBeenCalledWith('call_9');
    expect(voice.line?.answerIncoming).toHaveBeenCalledWith('call_9');
  });

  it("does not answer the line when another call's invite takes it during the server's answer", async () => {
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    ringingRows = [ringingCall];
    answerCall.mockImplementation(async () => {
      // The second caller's invite replaces the first on the line while the server answers.
      voice.options?.telnyx?.onIncoming?.({ from: '+12025550177', name: null });
      return { call: ringingCall, dial: { clientState: 'cs' } };
    });
    let result: unknown = 'pending';
    await act(async () => {
      result = await session.answer(null);
    });
    expect(result).toBeNull();
    expect(answerCall).toHaveBeenCalledWith('call_9');
    expect(voice.line?.answerIncoming).not.toHaveBeenCalled();
    expect(session.current).toBeNull();
  });

  it('never answers a record whose caller is not the one ringing on the line', async () => {
    activeCall = ringingCall;
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550177', name: null }));
    await waitFor(() => expect(session.incoming?.callId).toBe('call_9'));
    let result: unknown = null;
    await act(async () => {
      result = await session.answer('call_9');
    });
    expect(result).toMatchObject({ code: 'answer_not_ready' });
    expect(answerCall).not.toHaveBeenCalled();
    expect(voice.line?.answerIncoming).not.toHaveBeenCalled();
  });

  it('declines an invite that only the line knows', async () => {
    renderSession();
    await lineUp();
    act(() => voice.options?.telnyx?.onIncoming?.({ from: '+12025550142', name: null }));
    act(() => session.declineInvite());
    expect(voice.line?.declineIncoming).toHaveBeenCalled();
    expect(session.incoming).toBeNull();
  });
});

describe('polling for a call while the realtime socket is down', () => {
  it('asks for the active call every 3 s when idle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderSession('closed');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const start = activeFetches;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_100);
    });
    expect(activeFetches - start).toBeGreaterThanOrEqual(3);
  });

  it('does not poll while the socket is open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderSession('open');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    const start = activeFetches;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_100);
    });
    expect(activeFetches).toBe(start);
  });
});
