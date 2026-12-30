// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, NetworkError } from '../../lib/api';
import { holdVoiceLine } from '../../lib/voice-events';
import type {
  CallSessionProvider as Provider,
  useCallSession as UseCallSession,
} from './call-session';
import type { LineBanner as Banner } from './line-banner';

const connect = vi.hoisted(() => vi.fn());
const lines = vi.hoisted(() => [] as { lose?: () => void; disconnect: ReturnType<typeof vi.fn> }[]);

vi.mock('../../lib/voice', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/voice')>();
  return {
    ...actual,
    createVoiceClient: (_provider: string, options?: { telnyx?: { onLineLost?: () => void } }) => {
      const disconnect = vi.fn();
      const lose = options?.telnyx?.onLineLost;
      lines.push({ disconnect, ...(lose ? { lose } : {}) });
      return {
        connect,
        dial: vi.fn(),
        answer: vi.fn(),
        hangup: vi.fn().mockResolvedValue(undefined),
        setMuted: vi.fn(),
        sendDigits: vi.fn(),
        disconnect,
        hasIncoming: () => false,
      };
    },
  };
});

let CallSessionProvider: typeof Provider;
let useCallSession: typeof UseCallSession;
let LineBanner: typeof Banner;
let mint: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  ({ CallSessionProvider, useCallSession } = await import('./call-session'));
  ({ LineBanner } = await import('./line-banner'));
}, 60_000);

const token = () => ({
  data: {
    data: {
      provider: 'telnyx',
      token: 'secret-token-value',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
  },
  response: { status: 200 },
});
const refused = (status: number) => ({
  error: { error: { message: 'No.', code: 'refused' } },
  response: { status },
});

beforeEach(() => {
  lines.length = 0;
  connect.mockReset().mockResolvedValue(undefined);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(api, 'GET').mockImplementation((async (path: string) => {
    if (path === '/api/v1/voice/status') {
      return {
        data: { data: { provider: 'telnyx', connected: true, last4: 'abcd', paused: false } },
        response: { status: 200 },
      };
    }
    return { data: { data: null }, response: { status: 200 } };
  }) as unknown as typeof api.GET);
  mint = vi.fn();
  vi.spyOn(api, 'POST').mockImplementation(mint as unknown as typeof api.POST);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Status() {
  return <p data-testid="line">{useCallSession().line?.status ?? 'none'}</p>;
}

function renderDesk(handlers: { onUnauthorized?: () => void; onSignIn?: () => void } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CallSessionProvider realtimeStatus="open" {...handlers}>
        <LineBanner />
        <Status />
      </CallSessionProvider>
    </QueryClientProvider>,
  );
}

describe('a dead phone line is never silent', () => {
  it('shows no banner while the line comes up', async () => {
    mint.mockResolvedValue(token());
    renderDesk();
    await waitFor(() => expect(screen.getByTestId('line').textContent).toBe('ready'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('hands the line what the server says about ringing the phones too', async () => {
    const plain = token();
    mint.mockResolvedValue({ ...plain, data: { data: { ...plain.data.data, ringPhones: true } } });
    renderDesk();
    await waitFor(() => expect(screen.getByTestId('line').textContent).toBe('ready'));
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ ringPhones: true }));
  });

  it('shows the banner when the voice token cannot be minted, and logs no token', async () => {
    mint.mockResolvedValue(refused(401));
    renderDesk();
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain('Your line is offline. Sign in again to take calls.');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token-value');
  });

  it('a paused seat (402) shows the server words and Try now, never Sign in', async () => {
    mint.mockResolvedValue({
      error: { error: { message: 'Your seat is paused. Ask an admin.', code: 'seat_lapsed' } },
      response: { status: 402 },
    });
    const onUnauthorized = vi.fn();
    renderDesk({ onUnauthorized });
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain("Your line is offline, so calls won't ring here.");
    expect(banner.textContent).toContain('Your seat is paused. Ask an admin.');
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Try now' })).toBeTruthy();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('a refusal with no message still says calls will not ring here', async () => {
    mint.mockResolvedValue({ error: {}, response: { status: 409 } });
    renderDesk();
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toContain("calls won't ring here");
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('on a 401 tells the app to sign in again, and Sign in keeps the place', async () => {
    mint.mockResolvedValue(refused(401));
    const onUnauthorized = vi.fn();
    const onSignIn = vi.fn();
    renderDesk({ onUnauthorized, onSignIn });
    await screen.findByRole('alert');
    expect(onUnauthorized).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('retries a network failure with a growing wait, then the banner goes away', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mint
      .mockRejectedValueOnce(new NetworkError())
      .mockRejectedValueOnce(new NetworkError())
      .mockResolvedValue(token());
    renderDesk();
    const banner = await screen.findByRole('alert');
    // A network failure is not a sign-out: it says it is reconnecting and offers Try now.
    expect(banner.textContent).toContain('Trying to reconnect');
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(mint).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(mint).toHaveBeenCalledTimes(2);
    // The second wait is longer: 2 s is not enough.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(mint).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(mint).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByTestId('line').textContent).toBe('ready');
  });

  it('says so and brings up a new line when the SDK gives up on a line that was ready', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mint.mockResolvedValue(token());
    renderDesk();
    await waitFor(() => expect(screen.getByTestId('line').textContent).toBe('ready'));
    // Still offline when the SDK gives up: the banner shows, and it keeps trying.
    mint.mockRejectedValueOnce(new NetworkError());
    await act(async () => lines[0]?.lose?.());
    expect((await screen.findByRole('alert')).textContent).toContain('Trying to reconnect');
    expect(lines).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(screen.getByTestId('line').textContent).toBe('ready'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(lines).toHaveLength(2);
    expect(lines[0]?.disconnect).toHaveBeenCalled();
  });

  it('stays down without a notice while something holds it, then comes back by itself', async () => {
    mint.mockResolvedValue(token());
    renderDesk();
    await waitFor(() => expect(screen.getByTestId('line').textContent).toBe('ready'));
    let release = () => {};
    mint.mockResolvedValue(refused(403));
    act(() => {
      release = holdVoiceLine();
    });
    expect(lines[0]?.disconnect).toHaveBeenCalled();
    expect(screen.getByTestId('line').textContent).toBe('none');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mint).toHaveBeenCalledTimes(1);

    mint.mockResolvedValue(token());
    act(() => release());
    await waitFor(() => expect(lines).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('line').textContent).toBe('ready'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Try now asks again at once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mint.mockRejectedValueOnce(new ApiError(503, 'Down')).mockResolvedValue(token());
    renderDesk();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
    await waitFor(() => expect(mint).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
