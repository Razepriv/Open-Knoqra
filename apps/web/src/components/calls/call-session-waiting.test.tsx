// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../lib/api';
import { activeCallKey, type Call, callKey } from '../../lib/calls';
import type { IncomingInvite } from '../../lib/voice';
import type {
  CallSessionValue,
  CallSessionProvider as Provider,
  useCallSession as UseCallSession,
} from './call-session';

/** A second call ringing while one is live: shown apart, declinable, and the live call untouched. */

interface LineOptions {
  telnyx?: { onIncoming?: (invite: IncomingInvite) => void; onIncomingEnded?: () => void };
}
const voice = vi.hoisted(() => ({
  options: null as null | LineOptions,
  ringing: false,
  lines: 0,
  declineIncoming: vi.fn(),
  hangup: vi.fn(),
  setMuted: vi.fn(),
  disconnect: vi.fn(),
}));
const cancelCall = vi.hoisted(() => vi.fn());

vi.mock('../../lib/voice', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/voice')>()),
  createVoiceClient: (_provider: string, options: LineOptions = {}) => {
    voice.options = options;
    voice.lines += 1;
    return {
      connect: vi.fn().mockResolvedValue(undefined),
      dial: vi.fn(),
      answer: vi.fn(),
      hangup: voice.hangup,
      setMuted: voice.setMuted,
      sendDigits: vi.fn(),
      disconnect: voice.disconnect,
      hasIncoming: () => voice.ringing,
      answerIncoming: vi.fn(),
      declineIncoming: voice.declineIncoming,
    };
  },
}));
vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  useCancelCall: () => ({ mutateAsync: cancelCall }),
}));

const call = (patch: Partial<Call>): Call =>
  ({
    id: 'cl_live',
    direction: 'outbound',
    state: 'connected',
    fromE164: '+12025550100',
    toE164: '+12025550123',
    outcome: 'connected',
    contact: null,
    answeredAt: '2026-12-22T10:00:00.000Z',
    createdAt: new Date().toISOString(),
    ...patch,
  }) as unknown as Call;
const second = (patch: Partial<Call> = {}) =>
  call({
    id: 'cl_second',
    direction: 'inbound',
    state: 'ringing',
    fromE164: '+12025550177',
    toE164: '+12025550100',
    contact: { id: 'ct_7', displayName: 'Maya Lin' } as Call['contact'],
    ...patch,
  });

let CallSessionProvider: typeof Provider;
let useCallSession: typeof UseCallSession;
let session: CallSessionValue;
let active: Call | null;
let calls: Record<string, Call>;
let client: QueryClient;
let tokenMs: number;

beforeAll(async () => {
  ({ CallSessionProvider, useCallSession } = await import('./call-session'));
}, 60_000);

beforeEach(() => {
  voice.options = null;
  voice.ringing = false;
  voice.lines = 0;
  for (const fn of [voice.declineIncoming, voice.setMuted, voice.disconnect]) fn.mockReset();
  voice.hangup.mockReset().mockResolvedValue(undefined);
  cancelCall.mockReset().mockResolvedValue(undefined);
  tokenMs = 600_000;
  active = null;
  calls = { cl_live: call({}), cl_second: second() };
  vi.spyOn(api, 'GET').mockImplementation((async (
    path: string,
    init?: { params?: { path?: { id?: string } } },
  ) => {
    const data =
      path === '/api/v1/voice/status'
        ? { provider: 'telnyx', connected: true, last4: 'abcd', paused: false }
        : path === '/api/v1/calls/active'
          ? active
          : path === '/api/v1/calls/ringing'
            ? []
            : (calls[init?.params?.path?.id ?? ''] ?? null);
    return { data: { data }, response: { status: 200 } };
  }) as unknown as typeof api.GET);
  vi.spyOn(api, 'POST').mockImplementation((async () => ({
    data: {
      data: {
        provider: 'telnyx',
        token: 't',
        expiresAt: new Date(Date.now() + tokenMs).toISOString(),
      },
    },
    response: { status: 200 },
  })) as unknown as typeof api.POST);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Probe() {
  session = useCallSession();
  return null;
}

/** The line is up, then this session's call goes live. */
async function onACall() {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  render(
    <QueryClientProvider client={client}>
      <CallSessionProvider realtimeStatus="open">
        <Probe />
      </CallSessionProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(session.line?.status).toBe('ready'));
  await setActive(calls.cl_live ?? null);
  await waitFor(() => expect(session.current?.id).toBe('cl_live'));
}
async function setActive(next: Call | null) {
  active = next;
  await act(async () => {
    await client.invalidateQueries({ queryKey: activeCallKey });
    // The query tells its observers a task later.
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}
const invite = (from = '+12025550177', name: string | null = null) => {
  voice.ringing = true;
  act(() => voice.options?.telnyx?.onIncoming?.({ from, name }));
};

describe('a second call while one is live', () => {
  it('is named as waiting, and is not the full incoming dialog', async () => {
    await onACall();
    invite('+12025550177', 'MAYA L');
    expect(session.incoming).toBeNull();
    expect(session.waiting).toMatchObject({
      callId: null,
      fromE164: '+12025550177',
      callerName: 'MAYA L',
    });
    // Its record arrives as the user's newest call: still waiting, now with the contact.
    await setActive(second());
    expect(session.incoming).toBeNull();
    expect(session.waiting).toMatchObject({
      callId: 'cl_second',
      contact: { displayName: 'Maya Lin' },
    });
    expect(session.current?.id).toBe('cl_live');
  });

  it('is declined on the line and the server, and the live call goes on', async () => {
    await onACall();
    invite();
    await setActive(second());
    await act(async () => {
      await session.declineWaiting();
    });
    expect(voice.declineIncoming).toHaveBeenCalledTimes(1);
    expect(cancelCall).toHaveBeenCalledWith('cl_second');
    expect(cancelCall).toHaveBeenCalledTimes(1);
    expect(session.waiting).toBeNull();
    expect(session.current).toMatchObject({ id: 'cl_live', state: 'connected' });
    expect(voice.hangup).not.toHaveBeenCalled();
    expect(voice.setMuted).not.toHaveBeenCalled();
    expect(voice.disconnect).not.toHaveBeenCalled();
    expect(session.error).toBeNull();
  });

  it('declined before its record is known does not come back with it', async () => {
    await onACall();
    invite();
    await act(async () => {
      await session.declineWaiting();
    });
    expect(cancelCall).not.toHaveBeenCalled();
    await setActive(second());
    expect(session.waiting).toBeNull();
    // Nor as the full dialog when the live call ends a moment later.
    await act(async () => {
      client.setQueryData(callKey('cl_live'), call({ state: 'completed' }));
    });
    calls.cl_live = call({ state: 'completed' });
    await act(async () => {
      await client.invalidateQueries();
    });
    await waitFor(() => expect(session.current?.state).toBe('completed'));
    expect(session.incoming).toBeNull();
    // The same person calling again rings as usual.
    invite();
    expect(session.incoming).toMatchObject({ fromE164: '+12025550177' });
  });

  it('never cancels the record of another caller', async () => {
    await onACall();
    invite('+12025550188');
    await setActive(second());
    expect(session.waiting).toMatchObject({ callId: null, fromE164: '+12025550188' });
    await act(async () => {
      await session.declineWaiting();
    });
    expect(cancelCall).not.toHaveBeenCalled();
  });

  it('goes when the caller gives up', async () => {
    await onACall();
    invite();
    act(() => voice.options?.telnyx?.onIncomingEnded?.());
    expect(session.waiting).toBeNull();
  });

  it('becomes the ringing call when the live one ends, on the same line', async () => {
    // The token has run out by then: a new login would drop the caller.
    tokenMs = 30_000;
    await onACall();
    invite();
    calls.cl_live = call({ state: 'completed' });
    await act(async () => {
      await client.invalidateQueries({ queryKey: callKey('cl_live') });
    });
    await waitFor(() => expect(session.incoming).toMatchObject({ fromE164: '+12025550177' }));
    expect(session.waiting).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(voice.lines).toBe(1);
    expect(voice.disconnect).not.toHaveBeenCalled();
  });
});
