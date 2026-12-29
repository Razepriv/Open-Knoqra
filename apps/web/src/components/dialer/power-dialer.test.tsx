// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PowerDialer as PowerDialerComponent } from './power-dialer';

/*
 * Running a call list: the same consent check as the dialer, confirmed by the person for each
 * contact, and an outcome that belongs to the call the server recorded for that contact.
 */

type Item = {
  id: string;
  callId: string | null;
  contact: { id: string; displayName: string; company: null; phoneE164: string };
};

const FIRST: Item = {
  id: 'di_1',
  callId: null,
  contact: { id: 'ct_1', displayName: 'Ana Lead', company: null, phoneE164: '+12025550101' },
};
const SECOND: Item = {
  id: 'di_2',
  callId: null,
  contact: { id: 'ct_2', displayName: 'Ben Lead', company: null, phoneE164: '+12025550102' },
};

const state = vi.hoisted(() => ({
  sessions: [] as unknown[],
  /** What the server answers to "next". */
  serverItem: null as unknown,
  current: null as null | { id: string; state: string },
  calls: {} as Record<string, { id: string; state: string }>,
  outcome: 'needs_review',
  guard: null as unknown,
  next: vi.fn(),
  dial: vi.fn(),
  dismiss: vi.fn(),
  openOutcome: vi.fn(),
  complete: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/x">{children}</a>,
}));
vi.mock('../../extensions', () => ({ deskExtensions: () => [], deskSlot: () => null }));
vi.mock('../calls/call-session', () => ({
  useCallSession: () => ({
    current: state.current,
    dialing: false,
    error: null,
    dial: state.dial,
    dismiss: state.dismiss,
    openOutcome: state.openOutcome,
    clearError: vi.fn(),
  }),
  sessionErrorCopy: () => '',
}));
vi.mock('../../lib/voice-connection', () => ({
  useVoiceStatus: () => ({ data: { provider: 'telnyx' }, isPending: false }),
}));
vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  useCall: (id: string | undefined) => ({
    data: id ? state.calls[id] : undefined,
    isPending: !id || !state.calls[id],
    isError: false,
  }),
  usePreflight: ({ contactId }: { contactId?: string }) => ({
    data: contactId
      ? {
          to: '+12025550101',
          contact: { id: contactId, displayName: 'x' },
          decision: { outcome: state.outcome, reason: 'unknown_manual_call' },
          spend: { outcome: 'ok' },
          guard: state.guard,
        }
      : undefined,
    isPlaceholderData: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock('../../lib/dial-sessions', async (importActual) => {
  const idle = { isPending: false, isError: false, mutate: vi.fn() };
  return {
    ...(await importActual<typeof import('../../lib/dial-sessions')>()),
    useDialSessions: () => ({
      data: { items: state.sessions },
      isPending: false,
      isError: false,
    }),
    useCallQueue: () => ({
      data: {
        items: [],
        left: { noConsent: 0, wrongNumber: 0, coolingDown: 0, closedHours: 0 },
      },
      isPending: false,
      isError: false,
    }),
    useCreateDialSession: () => ({ ...idle, mutateAsync: vi.fn() }),
    useStartDialSession: () => ({ ...idle, mutateAsync: vi.fn() }),
    useNextDialItem: () => ({ ...idle, mutateAsync: state.next }),
    useCompleteDialItem: () => ({ ...idle, mutateAsync: state.complete }),
    useCancelDialSession: () => idle,
  };
});

const list = (id: string, name: string) => ({
  id,
  name,
  status: 'running',
  source: 'agent',
  counts: { total: 2, pending: 1, calling: 1, done: 0, skipped: 0 },
});

let PowerDialer: typeof PowerDialerComponent;

beforeAll(async () => {
  ({ PowerDialer } = await import('./power-dialer'));
}, 60_000);

beforeEach(() => {
  state.sessions = [list('ds_1', 'Leads')];
  state.serverItem = FIRST;
  state.current = null;
  state.calls = {};
  state.outcome = 'needs_review';
  state.guard = null;
  state.next.mockReset().mockImplementation(async () => ({ item: state.serverItem }));
  state.dial.mockReset().mockResolvedValue(undefined);
  state.complete.mockReset().mockResolvedValue({});
  state.dismiss.mockReset();
  state.openOutcome.mockReset();
});

afterEach(() => cleanup());

const callButton = (name = 'Ana Lead') =>
  screen.findByRole<HTMLButtonElement>('button', { name: `Call ${name}` });
const authorized = () =>
  screen.getByRole<HTMLInputElement>('checkbox', { name: /I'm authorized to call this number/ });

async function run() {
  const view = render(<PowerDialer />);
  fireEvent.click(screen.getByRole('button', { name: /^Leads/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByText('Ana Lead');
  return view;
}

/** The server placed `callId` for the first contact, and the Desk now shows that call. */
function placed(view: Awaited<ReturnType<typeof run>>, callId: string, callState: string) {
  state.serverItem = { ...FIRST, callId };
  state.calls[callId] = { id: callId, state: callState };
  state.current = state.calls[callId];
  view.rerender(<PowerDialer />);
}

describe('calling a contact without recorded consent', () => {
  it('waits for the person to confirm, then sends that confirmation with the list item', async () => {
    await run();
    expect((await callButton()).disabled).toBe(true);
    fireEvent.click(authorized());
    expect((await callButton()).disabled).toBe(false);
    fireEvent.click(await callButton());
    expect(state.dial).toHaveBeenCalledWith({
      contactId: 'ct_1',
      reviewConfirmed: true,
      dialItemId: 'di_1',
    });
  });

  it('asks again for the next contact', async () => {
    await run();
    fireEvent.click(authorized());
    state.serverItem = SECOND;
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect((await callButton('Ben Lead')).disabled).toBe(true);
    expect(authorized().checked).toBe(false);
  });

  it('does not ask, or claim a confirmation, when consent is on file', async () => {
    state.outcome = 'allowed';
    await run();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(await callButton());
    expect(state.dial).toHaveBeenCalledWith({
      contactId: 'ct_1',
      reviewConfirmed: false,
      dialItemId: 'di_1',
    });
  });

  it('cannot call a contact who opted out, only skip', async () => {
    state.outcome = 'blocked';
    await run();
    expect((await callButton()).disabled).toBe(true);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Skip' }).disabled).toBe(false);
  });

  it('sends the reason a call guard asks for', async () => {
    state.guard = {
      code: 'us_call_confirmation_required',
      attestations: ['business_line'],
      recipientLocalTime: null,
      retryAt: null,
    };
    await run();
    expect((await callButton()).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio'));
    fireEvent.click(await callButton());
    expect(state.dial).toHaveBeenCalledWith({
      contactId: 'ct_1',
      reviewConfirmed: true,
      attestation: 'business_line',
      dialItemId: 'di_1',
    });
  });
});

describe('the call an outcome is about', () => {
  it('is the one the server recorded for this contact', async () => {
    const view = await run();
    placed(view, 'cl_mine', 'completed');
    fireEvent.click(await screen.findByRole('button', { name: 'Log the outcome' }));
    expect(state.openOutcome).toHaveBeenCalledWith('cl_mine');
    fireEvent.click(screen.getByRole('button', { name: 'Next contact' }));
    await waitFor(() =>
      expect(state.complete).toHaveBeenCalledWith({
        id: 'ds_1',
        itemId: 'di_1',
        status: 'done',
        callId: 'cl_mine',
      }),
    );
  });

  it('is never a call to someone else that ended meanwhile', async () => {
    state.current = { id: 'cl_other', state: 'completed' };
    await run();
    expect(await callButton()).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Next contact' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => expect(state.complete).toHaveBeenCalled());
    expect(state.complete).toHaveBeenCalledWith({ id: 'ds_1', itemId: 'di_1', status: 'skipped' });
    expect(state.dismiss).not.toHaveBeenCalled();
  });

  it('is still there after a reload', async () => {
    state.serverItem = { ...FIRST, callId: 'cl_mine' };
    state.calls = { cl_mine: { id: 'cl_mine', state: 'completed' } };
    await run();
    expect(await screen.findByRole('button', { name: 'Next contact' })).toBeTruthy();
  });

  it('lets the person log it or call again when the call ended before an answer', async () => {
    const view = await run();
    placed(view, 'cl_mine', 'canceled');
    await waitFor(() => expect(state.next).toHaveBeenCalledTimes(2));
    expect(await callButton()).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next contact' })).toBeTruthy();
  });

  it('does not carry a contact over to another list', async () => {
    state.sessions = [list('ds_1', 'Leads'), list('ds_2', 'Renewals')];
    await run();
    fireEvent.click(screen.getByRole('button', { name: /^Renewals/ }));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
  });
});
