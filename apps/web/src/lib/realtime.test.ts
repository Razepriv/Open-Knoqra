import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  holdRealtime,
  onExtensionRealtime,
  onRealtimePauseStop,
  realtimeUrl,
  startRealtime,
} from './realtime';
import { onVoiceDisconnected } from './voice-events';

const leaveEndedWorkspace = vi.hoisted(() => vi.fn(async () => 'reloaded'));
vi.mock('./membership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./membership')>()),
  leaveEndedWorkspace,
}));

class StubSocket {
  static instances: StubSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  closed = false;
  constructor(readonly url: string) {
    StubSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.onclose?.({ code: 1000 });
  }
  open() {
    this.onopen?.();
  }
  message(data: unknown) {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
  drop(code = 1006) {
    this.onclose?.({ code });
  }
}

const ME = 'u_me';
const CALL = (state: string, id = 'cl_a', userId = ME) => ({
  id,
  userId,
  state,
  direction: 'outbound',
  createdAt: '2026-01-01T00:00:00.000Z',
});
const WALLET = {
  balanceMicros: 5,
  heldMicros: 0,
  availableMicros: 5,
  periodSpendMicros: 0,
  status: { outcome: 'ok', reason: 'ok' },
  dialStatus: { outcome: 'ok', reason: 'ok' },
};
const last = () => StubSocket.instances[StubSocket.instances.length - 1] as StubSocket;

function setup({ signedIn = true }: { signedIn?: boolean } = {}) {
  const queryClient = new QueryClient();
  if (signedIn) queryClient.setQueryData(['me'], { user: { id: ME } });
  const statuses: string[] = [];
  const stop = startRealtime({
    url: 'wss://app.test/api/v1/realtime',
    queryClient,
    WebSocketCtor: StubSocket as unknown as typeof WebSocket,
    onStatus: (s) => statuses.push(s),
  });
  return { queryClient, statuses, stop };
}

beforeEach(() => {
  vi.useFakeTimers();
  StubSocket.instances = [];
  leaveEndedWorkspace.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('realtimeUrl', () => {
  it('uses ws for http and wss for https, on the page origin', () => {
    expect(realtimeUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe(
      'ws://localhost:5173/api/v1/realtime',
    );
    expect(realtimeUrl({ protocol: 'https:', host: 'app.example.test' })).toBe(
      'wss://app.example.test/api/v1/realtime',
    );
  });
});

describe('startRealtime messages', () => {
  it('reports connecting then open', () => {
    const { statuses } = setup();
    expect(statuses).toEqual(['connecting']);
    last().open();
    expect(statuses).toEqual(['connecting', 'open']);
  });

  it('sets the active call and the call itself for a non-terminal update', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('ringing') });
    expect(queryClient.getQueryData(['calls', 'active'])).toEqual(CALL('ringing'));
    expect(queryClient.getQueryData(['calls', 'cl_a'])).toEqual(CALL('ringing'));
  });

  it('nulls the active call for a terminal update but keeps the call', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('ringing') });
    last().message({ type: 'call.updated', data: CALL('completed') });
    expect(queryClient.getQueryData(['calls', 'active'])).toBeNull();
    expect(queryClient.getQueryData(['calls', 'cl_a'])).toEqual(CALL('completed'));
  });

  it('does not null the active call when another call ends', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('connected', 'cl_a') });
    last().message({ type: 'call.updated', data: CALL('busy', 'cl_other') });
    expect(queryClient.getQueryData(['calls', 'active'])).toEqual(CALL('connected', 'cl_a'));
  });

  it('invalidates the call lists on call.updated', () => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().open();
    last().message({ type: 'call.updated', data: CALL('ringing') });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls', 'list'] });
  });

  it('sets the wallet on wallet.updated', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'wallet.updated', data: WALLET });
    expect(queryClient.getQueryData(['wallet'])).toEqual(WALLET);
  });

  it.each([
    ['x'],
    [[]],
    [null],
    [{ balanceMicros: 5 }],
    [{ ...WALLET, status: 'ok' }],
    [{ ...WALLET, dialStatus: undefined }],
  ])('refetches instead of caching a malformed wallet.updated (%j)', (data) => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().open();
    last().message({ type: 'wallet.updated', data });
    expect(queryClient.getQueryData(['wallet'])).toBeUndefined();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['wallet'] });
  });

  it('refetches calls instead of caching a call without direction or createdAt', () => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().open();
    last().message({ type: 'call.updated', data: { id: 'cl_a', state: 'ringing' } });
    expect(queryClient.getQueryData(['calls', 'active'])).toBeUndefined();
    expect(queryClient.getQueryData(['calls', 'cl_a'])).toBeUndefined();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls'] });
  });

  it("only invalidates the list for another member's call in progress", () => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().open();
    last().message({ type: 'call.updated', data: CALL('ringing', 'cl_b', 'u_other') });
    expect(queryClient.getQueryData(['calls', 'active'])).toBeUndefined();
    expect(queryClient.getQueryData(['calls', 'cl_b'])).toBeUndefined();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls', 'list'] });
  });

  it("keeps the signed-in user's call when another member's call rings", () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('connected', 'cl_a') });
    last().message({ type: 'call.updated', data: CALL('ringing', 'cl_b', 'u_other') });
    last().message({ type: 'call.updated', data: CALL('completed', 'cl_b', 'u_other') });
    expect(queryClient.getQueryData(['calls', 'active'])).toEqual(CALL('connected', 'cl_a'));
  });

  it('refetches the active call instead of writing it while the user is unknown', () => {
    const { queryClient } = setup({ signedIn: false });
    last().open();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().message({ type: 'call.updated', data: CALL('ringing') });
    expect(queryClient.getQueryData(['calls', 'active'])).toBeUndefined();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls', 'active'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls', 'list'] });
  });

  it('refetches calls instead of caching a call without its userId', () => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    const { userId: _drop, ...noUser } = CALL('ringing');
    last().open();
    last().message({ type: 'call.updated', data: noUser });
    expect(queryClient.getQueryData(['calls', 'active'])).toBeUndefined();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls'] });
  });

  it('ignores a call.updated that ranks below the cached state of the same call', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('ringing') });
    last().message({ type: 'call.updated', data: CALL('connected') });
    last().message({ type: 'call.updated', data: CALL('ringing') });
    last().message({ type: 'call.updated', data: CALL('initiating') });
    expect(queryClient.getQueryData(['calls', 'active'])).toEqual(CALL('connected'));
    expect(queryClient.getQueryData(['calls', 'cl_a'])).toEqual(CALL('connected'));
  });

  it('never brings an ended call back from a late, lower-ranked update', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('connected') });
    last().message({ type: 'call.updated', data: CALL('completed') });
    last().message({ type: 'call.updated', data: CALL('ending') });
    last().message({ type: 'call.updated', data: CALL('connected') });
    expect(queryClient.getQueryData(['calls', 'active'])).toBeNull();
    expect(queryClient.getQueryData(['calls', 'cl_a'])).toEqual(CALL('completed'));
  });

  it('applies an update of the same or a higher rank', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('ending') });
    last().message({ type: 'call.updated', data: { ...CALL('ending'), userId: ME } });
    last().message({ type: 'call.updated', data: CALL('busy') });
    expect(queryClient.getQueryData(['calls', 'cl_a'])).toEqual(CALL('busy'));
  });

  it('refetches the active call when another member takes my ringing call', () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('ringing') });
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().message({ type: 'call.updated', data: CALL('connected', 'cl_a', 'u_other') });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls', 'active'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls', 'list'] });
  });

  it("leaves my active call alone when another member's other call moves", () => {
    const { queryClient } = setup();
    last().open();
    last().message({ type: 'call.updated', data: CALL('connected') });
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().message({ type: 'call.updated', data: CALL('connected', 'cl_b', 'u_other') });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['calls', 'active'] });
    expect(queryClient.getQueryData(['calls', 'active'])).toEqual(CALL('connected'));
  });

  it('invalidates voicemails on voicemail.created', () => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().open();
    last().message({ type: 'voicemail.created', data: { id: 'vm_a' } });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['voicemails'] });
  });

  it('writes message.updated into the open thread at once, and refetches the inbox on conversation.updated', () => {
    const { queryClient } = setup();
    queryClient.setQueryData(['thread', 'cv_1'], {
      pages: [{ items: [], nextCursor: null }],
      pageParams: [undefined],
    });
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().open();
    const message = {
      id: 'mg_1',
      conversationId: 'cv_1',
      status: 'delivered',
      occurredAt: '2026-11-16T10:00:00.000Z',
      attachments: [],
      reactions: [],
      clientMessageId: null,
    };
    last().message({ type: 'message.updated', data: { conversationId: 'cv_1', message } });
    expect(
      queryClient.getQueryData<{ pages: Array<{ items: unknown[] }> }>(['thread', 'cv_1'])?.pages[0]
        ?.items,
    ).toEqual([{ kind: 'message', message }]);
    last().message({ type: 'conversation.updated', data: { conversationId: 'cv_1' } });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['conversations'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['conversation', 'cv_1'] });
    last().message({ type: 'channels.updated', data: {} });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['messaging-channels'] });
  });

  it('refetches the thread for a message frame it cannot read', () => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().open();
    last().message({
      type: 'message.updated',
      data: { conversationId: 'cv_1', message: { id: 'mg_1' } },
    });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['thread', 'cv_1'] });
  });

  it('refetches the inbox after a reconnect', () => {
    const { queryClient } = setup();
    last().open();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().drop();
    vi.advanceTimersByTime(1000);
    last().open();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['thread'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['conversations'] });
  });

  it('ignores pong, malformed and unknown frames', () => {
    const { queryClient } = setup();
    last().open();
    last().message('pong');
    last().message('{not json');
    last().message({ type: 'message.created', data: {} });
    expect(queryClient.getQueryData(['calls', 'active'])).toBeUndefined();
  });
});

describe('a call that rings while the first read of the call in progress is on its way', () => {
  /** The page's own read of `/calls/active`, each request answered by hand, oldest first. */
  function readActiveCall(queryClient: QueryClient) {
    const requests: { answer: (call: unknown) => void }[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey: ['calls', 'active'],
      queryFn: () =>
        new Promise<unknown>((resolve) => {
          requests.push({ answer: resolve });
        }),
    });
    onTestFinished(observer.subscribe(() => {}));
    const answer = async (index: number, call: unknown) => {
      requests[index]?.answer(call);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { requests, answer, active: () => queryClient.getQueryData(['calls', 'active']) };
  }

  it('asks again on the first open, and drops the answer from before the ring', async () => {
    const { queryClient } = setup();
    const { requests, answer, active } = readActiveCall(queryClient);
    expect(requests).toHaveLength(1);
    // The server answered "no call", the call rang, and only then did the socket open.
    last().open();
    await answer(0, null);
    expect(requests).toHaveLength(2);
    await answer(1, CALL('ringing'));
    expect(active()).toEqual(CALL('ringing'));
  });

  it('asks again when the first open only comes after a failed attempt', async () => {
    const { queryClient } = setup();
    const { requests, answer, active } = readActiveCall(queryClient);
    last().drop();
    vi.advanceTimersByTime(1_000);
    last().open();
    await answer(0, null);
    expect(requests).toHaveLength(2);
    await answer(1, CALL('ringing'));
    expect(active()).toEqual(CALL('ringing'));
  });

  it('asks again for a frame that comes before the signed-in user is known', async () => {
    const { queryClient } = setup({ signedIn: false });
    last().open();
    const { requests, answer, active } = readActiveCall(queryClient);
    last().message({ type: 'call.updated', data: CALL('ringing') });
    await answer(0, null);
    expect(requests).toHaveLength(2);
    await answer(1, CALL('ringing'));
    expect(active()).toEqual(CALL('ringing'));
  });

  it('asks again for a call frame it cannot read', async () => {
    const { queryClient } = setup();
    last().open();
    const { requests, answer, active } = readActiveCall(queryClient);
    last().message({ type: 'call.updated', data: { id: 'cl_a', state: 'ringing' } });
    await answer(0, null);
    expect(requests).toHaveLength(2);
    await answer(1, CALL('ringing'));
    expect(active()).toEqual(CALL('ringing'));
  });

  it('keeps the call a frame wrote when the older answer arrives after it', async () => {
    const { queryClient } = setup();
    last().open();
    const { requests, answer, active } = readActiveCall(queryClient);
    last().message({ type: 'call.updated', data: CALL('ringing') });
    await answer(0, null);
    expect(active()).toEqual(CALL('ringing'));
    // The read is asked again rather than dropped: it may know of another call.
    expect(requests).toHaveLength(2);
    await answer(1, CALL('ringing'));
    expect(active()).toEqual(CALL('ringing'));
  });

  it('still finds my other call when a frame says one of mine ended', async () => {
    const { queryClient } = setup();
    last().open();
    const { answer, active } = readActiveCall(queryClient);
    last().message({ type: 'call.updated', data: CALL('completed', 'cl_old') });
    // Answered before the end: the ended call must not come back.
    await answer(0, CALL('connected', 'cl_old'));
    expect(active()).toBeNull();
    await answer(1, CALL('ringing', 'cl_new'));
    expect(active()).toEqual(CALL('ringing', 'cl_new'));
  });

  it('does not ask again for a frame when no read is on its way', async () => {
    const { queryClient } = setup();
    last().open();
    const { requests, answer } = readActiveCall(queryClient);
    await answer(0, null);
    last().message({ type: 'call.updated', data: CALL('ringing') });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
  });
});

describe('the call on screen while a read of it is on its way', () => {
  /** The call window's read of `/calls/cl_a`, each request answered by hand, oldest first. */
  function readCall(queryClient: QueryClient) {
    const requests: { answer: (call: unknown) => void }[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey: ['calls', 'cl_a'],
      queryFn: () =>
        new Promise<unknown>((resolve) => {
          requests.push({ answer: resolve });
        }),
    });
    onTestFinished(observer.subscribe(() => {}));
    const answer = async (index: number, call: unknown) => {
      requests[index]?.answer(call);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { requests, answer, shown: () => queryClient.getQueryData(['calls', 'cl_a']) };
  }

  it('keeps the end of the call when the first read answers from before it', async () => {
    const { queryClient } = setup();
    last().open();
    const { requests, answer, shown } = readCall(queryClient);
    last().message({ type: 'call.updated', data: CALL('completed') });
    await answer(0, CALL('connected'));
    expect(shown()).toEqual(CALL('completed'));
    expect(requests).toHaveLength(2);
    await answer(1, CALL('completed'));
    expect(shown()).toEqual(CALL('completed'));
  });

  it('keeps the end of the call when a later read answers from before it', async () => {
    const { queryClient } = setup();
    last().open();
    const { requests, answer, shown } = readCall(queryClient);
    await answer(0, CALL('connected'));
    void queryClient.invalidateQueries({ queryKey: ['calls', 'cl_a'] });
    expect(requests).toHaveLength(2);
    last().message({ type: 'call.updated', data: CALL('completed') });
    await answer(1, CALL('connected'));
    expect(shown()).toEqual(CALL('completed'));
    await answer(2, CALL('completed'));
    expect(shown()).toEqual(CALL('completed'));
  });

  it('asks again for a frame that comes before the signed-in user is known', async () => {
    const { queryClient } = setup({ signedIn: false });
    last().open();
    const { requests, answer, shown } = readCall(queryClient);
    last().message({ type: 'call.updated', data: CALL('completed') });
    await answer(0, CALL('connected'));
    expect(requests).toHaveLength(2);
    await answer(1, CALL('completed'));
    expect(shown()).toEqual(CALL('completed'));
  });

  it('asks again for a call frame it cannot read', async () => {
    const { queryClient } = setup();
    last().open();
    const { requests, answer, shown } = readCall(queryClient);
    last().message({ type: 'call.updated', data: { id: 'cl_a', state: 'completed' } });
    await answer(0, CALL('connected'));
    expect(requests).toHaveLength(2);
    await answer(1, CALL('completed'));
    expect(shown()).toEqual(CALL('completed'));
  });

  it('asks again on the first open when the call was read before it', async () => {
    const { queryClient } = setup();
    const { requests, answer, shown } = readCall(queryClient);
    await answer(0, CALL('connected'));
    // The other side hung up here: the frame went out before the socket was open.
    last().open();
    expect(requests).toHaveLength(2);
    await answer(1, CALL('completed'));
    expect(shown()).toEqual(CALL('completed'));
  });

  it('asks again on the first open, and drops the read from before it', async () => {
    const { queryClient } = setup();
    const { requests, answer, shown } = readCall(queryClient);
    last().open();
    await answer(0, CALL('connected'));
    expect(requests).toHaveLength(2);
    await answer(1, CALL('completed'));
    expect(shown()).toEqual(CALL('completed'));
  });

  it('asks again when the first open only comes after a failed attempt', async () => {
    const { queryClient } = setup();
    const { requests, answer, shown } = readCall(queryClient);
    last().drop();
    vi.advanceTimersByTime(1_000);
    last().open();
    await answer(0, CALL('connected'));
    expect(requests).toHaveLength(2);
    await answer(1, CALL('completed'));
    expect(shown()).toEqual(CALL('completed'));
  });

  it('does not ask again for a frame when no read is on its way', async () => {
    const { queryClient } = setup();
    last().open();
    const { requests, answer, shown } = readCall(queryClient);
    await answer(0, CALL('ringing'));
    last().message({ type: 'call.updated', data: CALL('connected') });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    expect(shown()).toEqual(CALL('connected'));
  });

  it('is not dropped when a colleague takes another call of mine that rings', async () => {
    const { queryClient } = setup();
    last().open();
    queryClient.setQueryData(['calls', 'active'], CALL('ringing', 'cl_b'));
    const { requests, answer, shown } = readCall(queryClient);
    last().message({ type: 'call.updated', data: CALL('connected', 'cl_b', 'u_other') });
    await answer(0, CALL('connected'));
    expect(requests).toHaveLength(1);
    expect(shown()).toEqual(CALL('connected'));
  });
});

describe('startRealtime connection', () => {
  it('pings every 25 seconds while open', () => {
    setup();
    last().open();
    vi.advanceTimersByTime(24_999);
    expect(last().sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(last().sent).toEqual(['ping']);
    vi.advanceTimersByTime(25_000);
    expect(last().sent).toEqual(['ping', 'ping']);
  });

  it('reconnects with backoff 1, 2, 4 ... capped at 30 seconds', () => {
    const { statuses } = setup();
    const waits: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const count = StubSocket.instances.length;
      last().drop();
      let waited = 0;
      while (StubSocket.instances.length === count && waited < 40_000) {
        vi.advanceTimersByTime(500);
        waited += 500;
      }
      waits.push(waited);
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    expect(statuses).toContain('closed');
  });

  it('resets the backoff after a successful open', () => {
    setup();
    last().drop();
    vi.advanceTimersByTime(1_000);
    last().drop();
    vi.advanceTimersByTime(2_000);
    last().open();
    last().drop();
    const count = StubSocket.instances.length;
    vi.advanceTimersByTime(999);
    expect(StubSocket.instances.length).toBe(count);
    vi.advanceTimersByTime(1);
    expect(StubSocket.instances.length).toBe(count + 1);
  });

  it('refetches only the calls themselves on the first open, and everything on a reconnect', () => {
    const { queryClient } = setup();
    const calls = [
      ['calls', 'active'],
      ['calls', 'cl_a'],
    ];
    const others = [
      ['calls', 'list', 'all'],
      ['calls', 'preflight', '+12025550171'],
      ['wallet'],
      ['voicemails'],
      ['conversations'],
    ];
    for (const key of [...calls, ...others]) queryClient.setQueryData(key, null);
    last().open();
    // A call that rang, moved or ended before the socket opened was never sent to it.
    const cached = queryClient.getQueryCache().getAll();
    expect(cached.filter((q) => q.state.isInvalidated).map((q) => q.queryKey)).toEqual(calls);
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().drop();
    vi.advanceTimersByTime(1_000);
    last().open();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['wallet'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['voicemails'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['conversations'] });
  });

  it('refetches everything when the first open only comes after failed attempts', () => {
    const { queryClient } = setup();
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    last().drop();
    vi.advanceTimersByTime(1_000);
    last().open();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['calls'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['wallet'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['voicemails'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['conversations'] });
  });

  it('tells the extensions after a reconnect, not after a clean first open', () => {
    setup();
    const heard: string[] = [];
    const stopListening = onExtensionRealtime((event) => heard.push(event.type));
    try {
      last().open();
      expect(heard).toEqual([]);
      last().drop();
      vi.advanceTimersByTime(1_000);
      last().open();
      expect(heard).toEqual(['reconnected']);
    } finally {
      stopListening();
    }
  });

  it('stops pinging after the socket drops', () => {
    setup();
    const first = last();
    first.open();
    first.drop();
    vi.advanceTimersByTime(60_000);
    expect(first.sent).toEqual([]);
  });

  it('starts no ping and applies nothing when stopped before the socket opens', () => {
    const { stop, queryClient } = setup();
    const ws = last();
    const onmessage = ws.onmessage;
    stop();
    ws.onopen?.();
    onmessage?.({ data: JSON.stringify({ type: 'wallet.updated', data: WALLET }) });
    vi.advanceTimersByTime(60_000);
    expect(ws.sent).toEqual([]);
    expect(queryClient.getQueryData(['wallet'])).toBeUndefined();
  });

  it('surfaces an apply failure instead of swallowing it', () => {
    const { queryClient } = setup();
    vi.spyOn(queryClient, 'setQueryData').mockImplementation(() => {
      throw new Error('cache broke');
    });
    const queued: (() => void)[] = [];
    const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((fn) => {
      queued.push(fn);
    });
    last().open();
    last().message({ type: 'call.updated', data: CALL('ringing') });
    spy.mockRestore();
    expect(queued).toHaveLength(1);
    expect(() => queued[0]?.()).toThrow('cache broke');
  });

  it('closes the socket and never reconnects after stop', () => {
    const { stop, statuses } = setup();
    const first = last();
    first.open();
    stop();
    expect(first.closed).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(StubSocket.instances.length).toBe(1);
    expect(statuses.at(-1)).toBe('closed');
  });

  it('leaves the workspace and never reconnects when the membership ended (4403)', () => {
    const { statuses } = setup();
    const first = last();
    first.open();
    first.drop(4403);
    expect(leaveEndedWorkspace).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(120_000);
    expect(StubSocket.instances.length).toBe(1);
    expect(statuses.at(-1)).toBe('closed');
  });

  it('stops without leaving when access to the workspace is paused (4402), and reads again', () => {
    const { queryClient, statuses } = setup();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const first = last();
    first.open();
    const dropped = vi.fn();
    const off = onVoiceDisconnected(dropped);
    const pauseStops = vi.fn();
    const offPause = onRealtimePauseStop(pauseStops);
    first.drop(4402);
    off();
    offPause();
    // The voice line goes too: it would still ring on the workspace's login.
    expect(dropped).toHaveBeenCalledTimes(1);
    // The edition hears of it, to bring the connection back if a fresh read finds no pause.
    expect(pauseStops).toHaveBeenCalledTimes(1);
    expect(leaveEndedWorkspace).not.toHaveBeenCalled();
    // The next reads get the API's answer (402 seat_lapsed), which the edition's notice explains.
    expect(invalidate).toHaveBeenCalledWith();
    vi.advanceTimersByTime(120_000);
    expect(StubSocket.instances.length).toBe(1);
    expect(statuses.at(-1)).toBe('closed');
  });

  it('still reconnects after an ordinary drop', () => {
    setup();
    last().open();
    last().drop(1006);
    vi.advanceTimersByTime(2_000);
    expect(StubSocket.instances.length).toBe(2);
    expect(leaveEndedWorkspace).not.toHaveBeenCalled();
  });

  it('opens no socket while an edition holds it, and reconnects once the hold is lifted', () => {
    setup();
    const release = holdRealtime();
    last().drop(1006);
    vi.advanceTimersByTime(120_000);
    expect(StubSocket.instances.length).toBe(1);
    release();
    vi.advanceTimersByTime(30_000);
    expect(StubSocket.instances.length).toBe(2);
  });
});
