// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { api, meQueryKey } from '../../lib/api';
import type { Call } from '../../lib/calls';
import { useRealtime } from '../../lib/realtime';
import type {
  CallSessionValue,
  CallSessionProvider as Provider,
  useCallSession as UseCallSession,
} from './call-session';

// A page reloaded during a call: the real live connection and the real call session together. The
// call ends while the page still reads it, and must not stay on screen as connected.

class StubSocket {
  static last: StubSocket;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor() {
    StubSocket.last = this;
  }
  send() {}
  close() {}
}

const callIn = (state: string) =>
  ({
    id: 'call_1',
    userId: 'u_me',
    direction: 'outbound',
    state,
    outcome: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  }) as unknown as Call;

let CallSessionProvider: typeof Provider;
let useCallSession: typeof UseCallSession;
let session: CallSessionValue;
/** What the server knows now. A read gets the answer from the moment it was asked. */
let serverState: string;
/** Holds back the answers to reads of the call by its id until it is resolved. */
let hold: Promise<void>;
let release: () => void;
let reads: number;

beforeAll(async () => {
  ({ CallSessionProvider, useCallSession } = await import('./call-session'));
}, 60_000);

beforeEach(() => {
  serverState = 'answered';
  reads = 0;
  hold = new Promise((resolve) => {
    release = resolve;
  });
  vi.spyOn(api, 'GET').mockImplementation((async (path: string) => {
    const call = callIn(serverState);
    const answer = (data: unknown) => ({ data: { data }, response: { status: 200 } });
    if (path === '/api/v1/calls/active') return answer(serverState === 'completed' ? null : call);
    if (path === '/api/v1/calls/{id}') {
      reads += 1;
      if (reads === 1) await hold;
      return answer(call);
    }
    return answer({ provider: 'none', connected: false, last4: null, paused: false });
  }) as unknown as typeof api.GET);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Probe() {
  session = useCallSession();
  return null;
}

function Desk() {
  const { status } = useRealtime({ WebSocketCtor: StubSocket as unknown as typeof WebSocket });
  return (
    <CallSessionProvider realtimeStatus={status}>
      <Probe />
    </CallSessionProvider>
  );
}

function reloadDesk() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  queryClient.setQueryData(meQueryKey, { user: { id: 'u_me' } });
  render(
    <QueryClientProvider client={queryClient}>
      <Desk />
    </QueryClientProvider>,
  );
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

it('shows a call as ended when its end arrives before the first read of it answers', async () => {
  reloadDesk();
  act(() => StubSocket.last.onopen?.());
  await waitFor(() => expect(reads).toBeGreaterThan(0));
  serverState = 'completed';
  act(() =>
    StubSocket.last.onmessage?.({
      data: JSON.stringify({ type: 'call.updated', data: callIn('completed') }),
    }),
  );
  release();
  await settle();
  expect(session.current?.state).toBe('completed');
});

it('shows a call as ended when it ended just before the live connection opened', async () => {
  reloadDesk();
  release();
  await waitFor(() => expect(session.current?.state).toBe('answered'));
  // Its `call.updated` went out while this page had no open socket, so it never comes.
  serverState = 'completed';
  act(() => StubSocket.last.onopen?.());
  await settle();
  expect(session.current?.state).toBe('completed');
});
