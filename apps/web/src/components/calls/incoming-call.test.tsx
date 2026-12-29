// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingRing } from './call-session';

const session = vi.hoisted(() => ({
  incoming: null as IncomingRing | null,
  answer: vi.fn(),
  declineInvite: vi.fn(),
}));
const cancel = vi.hoisted(() => vi.fn());

vi.mock('./call-session', async (importActual) => ({
  ...(await importActual<typeof import('./call-session')>()),
  useCallSession: () => session,
}));
vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  useCancelCall: () => ({ mutate: cancel, isError: false, isPending: false }),
}));

import { IncomingCall } from './incoming-call';

afterEach(() => {
  cleanup();
  session.incoming = null;
  session.answer.mockReset();
  session.declineInvite.mockReset();
  cancel.mockReset();
  document.title = '';
});

describe('the incoming call dialog', () => {
  it('opens with the caller number from the line before the server has a record', () => {
    session.incoming = { callId: null, fromE164: '+12025550142', callerName: null, contact: null };
    render(<IncomingCall />);
    expect(screen.getByRole('dialog', { name: 'Incoming call' })).toBeTruthy();
    expect(screen.getAllByText(/202.*555.*0142/).length).toBeGreaterThan(0);
  });

  it('flashes the tab title while it rings', () => {
    document.title = 'Calls';
    session.incoming = { callId: null, fromE164: '+12025550142', callerName: null, contact: null };
    render(<IncomingCall />);
    expect(document.title).toBe('Incoming call');
  });

  it('names a caller who shows no number', () => {
    session.incoming = { callId: null, fromE164: '', callerName: null, contact: null };
    render(<IncomingCall />);
    expect(screen.getAllByText('No caller ID').length).toBeGreaterThan(0);
    expect(screen.getByText('The caller is not showing their number.')).toBeTruthy();
  });

  it('says it is connecting, and takes no second press, while the answer goes through', async () => {
    let finish: (value: null) => void = () => undefined;
    session.answer.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    session.incoming = { callId: null, fromE164: '+12025550142', callerName: null, contact: null };
    render(<IncomingCall />);
    fireEvent.click(screen.getByRole('button', { name: /answer/i }));
    const busy = await screen.findByRole('button', { name: /connecting/i });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    expect(session.answer).toHaveBeenCalledTimes(1);
    finish(null);
    await screen.findByRole('button', { name: /^answer$/i });
  });

  it('shows nothing when nothing rings', () => {
    render(<IncomingCall />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('answers with no server id while only the line knows the call', async () => {
    session.answer.mockResolvedValue(null);
    session.incoming = { callId: null, fromE164: '+12025550142', callerName: null, contact: null };
    render(<IncomingCall />);
    fireEvent.click(screen.getByRole('button', { name: /answer/i }));
    await waitFor(() => expect(session.answer).toHaveBeenCalledWith(null));
  });

  it('answers with the server id once it is known', async () => {
    session.answer.mockResolvedValue(null);
    session.incoming = {
      callId: 'call_9',
      fromE164: '+12025550142',
      callerName: null,
      contact: null,
    };
    render(<IncomingCall />);
    fireEvent.click(screen.getByRole('button', { name: /answer/i }));
    await waitFor(() => expect(session.answer).toHaveBeenCalledWith('call_9'));
  });

  it('rings again when a declined caller calls back, but not for the declined call', () => {
    const from = '+12025550142';
    const ring = { callId: null, fromE164: from, callerName: null, contact: null };
    session.incoming = { ...ring, invite: { from, name: null } };
    const view = render(<IncomingCall />);
    fireEvent.click(screen.getByRole('button', { name: /decline/i }));
    expect(screen.queryByRole('dialog')).toBeNull();
    // The server's record of the declined call arrives late.
    session.incoming = { ...ring, callId: 'call_1' };
    view.rerender(<IncomingCall />);
    expect(screen.queryByRole('dialog')).toBeNull();
    session.incoming = null;
    view.rerender(<IncomingCall />);
    // The same number calls again.
    session.incoming = { ...ring, invite: { from, name: null } };
    view.rerender(<IncomingCall />);
    expect(screen.getByRole('dialog', { name: 'Incoming call' })).toBeTruthy();
  });

  it('declines the line at once, and the server record when there is one', () => {
    session.incoming = {
      callId: 'call_9',
      fromE164: '+12025550142',
      callerName: null,
      contact: null,
    };
    render(<IncomingCall />);
    fireEvent.click(screen.getByRole('button', { name: /decline/i }));
    expect(session.declineInvite).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith('call_9', expect.anything());
  });
});

describe('a call ringing while the tab is in the background', () => {
  const notes: { title: string; close: ReturnType<typeof vi.fn>; onclick: (() => void) | null }[] =
    [];
  let ringtone: HTMLAudioElement;
  let playing: boolean;

  function setHidden(hidden: boolean) {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  beforeEach(() => {
    notes.length = 0;
    playing = false;
    vi.stubGlobal(
      'Notification',
      class {
        static permission = 'granted';
        onclick: (() => void) | null = null;
        close = vi.fn();
        constructor(readonly title: string) {
          notes.push(this);
        }
      },
    );
    // The phone SDK's own ring element, which the browser refused to start.
    ringtone = document.createElement('audio');
    ringtone.id = '_ringtone';
    Object.defineProperty(ringtone, 'paused', { configurable: true, get: () => !playing });
    ringtone.play = vi.fn(async () => {
      playing = true;
    });
    document.body.appendChild(ringtone);
    setHidden(true);
  });

  afterEach(() => {
    ringtone.remove();
    Reflect.deleteProperty(document, 'hidden');
    vi.unstubAllGlobals();
  });

  it('shows the notification, rings and flashes the title, and the click opens the dialog', () => {
    document.title = 'Calls';
    session.incoming = {
      callId: 'c1',
      fromE164: '+12025550142',
      callerName: 'Ada Lovelace',
      contact: null,
    };
    vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    render(<IncomingCall />);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.title).toBe('Incoming call from Ada Lovelace');
    expect(ringtone.play).toHaveBeenCalled();
    expect(document.title).toBe('Incoming call');
    // The person closed the dialog, then clicks the notification: it opens again.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => notes[0]?.onclick?.());
    expect(screen.getByRole('dialog', { name: 'Incoming call' })).toBeTruthy();
  });

  it('clears the notification, the sound and the title when the call is answered elsewhere', () => {
    document.title = 'Calls';
    session.incoming = { callId: 'c1', fromE164: '+12025550142', callerName: null, contact: null };
    const { rerender } = render(<IncomingCall />);
    expect(notes).toHaveLength(1);
    session.incoming = null;
    rerender(<IncomingCall />);
    expect(notes[0]?.close).toHaveBeenCalled();
    expect(document.title).not.toBe('Incoming call');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
