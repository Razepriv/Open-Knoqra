// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceError } from '../../lib/voice';
import type { CallSessionValue, IncomingRing } from './call-session';

const session = vi.hoisted(() => ({
  error: null as unknown,
  clearError: vi.fn(),
  incoming: null as unknown,
  waiting: null as unknown,
  declineWaiting: vi.fn(),
  line: null,
}));
const place = vi.hoisted(() => ({ path: '/inbox' }));
vi.mock('./call-session', async (importActual) => ({
  ...(await importActual<typeof import('./call-session')>()),
  useCallSession: () => session as unknown as CallSessionValue,
}));
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  useRouterState: () => place.path,
}));

import { CallNotices } from './call-notices';

const maya: IncomingRing = {
  callId: 'cl_2',
  fromE164: '+12025550177',
  callerName: null,
  contact: { id: 'ct_7', displayName: 'Maya Lin' } as IncomingRing['contact'],
};

afterEach(() => {
  cleanup();
  session.error = null;
  session.incoming = null;
  session.waiting = null;
  session.clearError.mockReset();
  session.declineWaiting.mockReset();
  place.path = '/inbox';
  document.title = '';
});

describe('a call error', () => {
  it('shows on any page, and can be dismissed', () => {
    session.error = new VoiceError('hangup_failed');
    render(<CallNotices />);
    const text = screen.getByRole('alert').textContent ?? '';
    expect(text.length).toBeGreaterThan(10);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(session.clearError).toHaveBeenCalled();
  });

  it('is left to the Calls page there, which shows it by the dialer', () => {
    place.path = '/calls';
    session.error = new VoiceError('hangup_failed');
    render(<CallNotices />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is left to the incoming call dialog while that is open', () => {
    session.error = new VoiceError('mic_denied');
    session.incoming = maya;
    render(<CallNotices />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a call waiting', () => {
  it.each(['/inbox', '/calls'])('names the caller and offers Decline only, on %s', (path) => {
    place.path = path;
    session.waiting = maya;
    session.declineWaiting.mockResolvedValue(null);
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    render(<CallNotices />);
    expect(screen.getByRole('alert').textContent).toContain('Maya Lin');
    expect(screen.getByRole('alert').textContent).toMatch(/202.*555.*0177/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /answer/i })).toBeNull();
    // It never takes the focus from what the person is doing.
    expect(document.activeElement).toBe(field);
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(session.declineWaiting).toHaveBeenCalledTimes(1);
    field.remove();
  });

  it('says when the decline did not go through', async () => {
    session.waiting = maya;
    session.declineWaiting.mockResolvedValue(new VoiceError('hangup_failed'));
    render(<CallNotices />);
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toMatch(/could not|couldn't/i),
    );
  });
});
