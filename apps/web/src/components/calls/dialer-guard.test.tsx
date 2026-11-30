// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Dialer as DialerComponent } from './dialer';

/*
 * The dialer's Call button with a call guard in the pre-call check. The banner is stubbed to a
 * button that reports a chosen reason; its own rendering is tested in dial-state-banner.test.tsx.
 */

const state = vi.hoisted(() => ({
  guard: null as unknown,
  outcome: 'needs_review' as string,
  dial: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/setup">{children}</a>,
}));

// The open-source build: no extensions (the setup link reads the edition's `providesNumbers`).
vi.mock('../../extensions', () => ({ deskExtensions: () => [], deskSlot: () => null }));

vi.mock('./call-session', () => ({
  useCallSession: () => ({
    current: null,
    dialing: false,
    realtime: 'open',
    error: null,
    dial: state.dial,
    clearError: vi.fn(),
  }),
  sessionErrorCopy: () => '',
}));

vi.mock('./dial-state-banner', () => ({
  DialStateBanner: ({ onAttestationChange }: { onAttestationChange: (value: string) => void }) => (
    <button type="button" onClick={() => onAttestationChange('business_line')}>
      Choose business line
    </button>
  ),
}));

vi.mock('../../lib/voice-connection', () => ({
  useVoiceStatus: () => ({ data: { provider: 'telnyx' }, isPending: false }),
}));

vi.mock('../../lib/contacts', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/contacts')>()),
  useContacts: () => ({ data: undefined }),
}));

vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  usePreflight: ({ to }: { to?: string }) => ({
    data: {
      to: to ?? '',
      contact: null,
      decision: { outcome: state.outcome, reason: 'unknown_manual_call' },
      spend: { outcome: 'ok' },
      guard: state.guard,
    },
    isPlaceholderData: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

let Dialer: typeof DialerComponent;

beforeAll(async () => {
  ({ Dialer } = await import('./dialer'));
}, 60_000);

afterEach(() => {
  cleanup();
  state.dial.mockReset();
  state.outcome = 'needs_review';
});

const callButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Call' });

describe('Dialer and a call guard', () => {
  // Consent is on file, so only the guard can stop these calls.
  it.each(['outside_calling_window', 'daily_call_cap'])(
    'keeps Call disabled while the guard refuses (%s) even with consent on file',
    (code) => {
      state.outcome = 'allowed';
      state.guard = { code, attestations: [] };
      render(<Dialer initialTo="+12125550123" />);
      expect(callButton().disabled).toBe(true);
    },
  );

  it('enables Call with consent on file and no guard', () => {
    state.outcome = 'allowed';
    state.guard = null;
    render(<Dialer initialTo="+12125550123" />);
    expect(callButton().disabled).toBe(false);
  });

  it('enables Call once a reason is chosen, and dials with it', () => {
    state.guard = {
      code: 'us_call_confirmation_required',
      attestations: ['recipient_requested', 'business_line'],
    };
    render(<Dialer initialTo="+12125550123" />);
    expect(callButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Choose business line' }));
    expect(callButton().disabled).toBe(false);
    fireEvent.click(callButton());
    expect(state.dial).toHaveBeenCalledWith({
      to: '+12125550123',
      reviewConfirmed: true,
      attestation: 'business_line',
    });
  });
});
