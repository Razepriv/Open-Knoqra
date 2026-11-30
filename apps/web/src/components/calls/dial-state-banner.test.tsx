// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import { type CallGuard, type CallPreflight, VOICE_PAUSED_COPY } from '../../lib/calls';
import { DialStateBanner } from './dial-state-banner';

vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: ReactNode }) => <a href="/contacts">{children}</a>,
}));

// The open-source build has no extensions; KNOQRA Cloud's sets `providesNumbers`. Each test picks.
const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({
  deskExtensions: () => editions.list,
  deskSlot: (slot: keyof DeskExtension) =>
    editions.list.find((extension) => extension[slot])?.[slot] ?? null,
}));

afterEach(() => {
  cleanup();
  editions.list = [];
});

const guard = (over: Partial<CallGuard>): CallGuard => ({
  code: 'outside_calling_window',
  message: 'the server words',
  recipientLocalTime: null,
  recipientTimeZone: null,
  windowStart: null,
  windowEnd: null,
  retryAt: null,
  attestations: [],
  ...over,
});

const preflight = (over: Partial<CallPreflight>): CallPreflight => ({
  to: '+12125550123',
  contact: null,
  decision: { outcome: 'needs_review', reason: 'unknown_manual_call' },
  spend: { outcome: 'ok', reason: 'ok' } as CallPreflight['spend'],
  reserveMicros: 100_000,
  includedMinutes: 0,
  rate: null,
  guard: null,
  ...over,
});

function renderBanner(p: CallPreflight) {
  const onAttestationChange = vi.fn();
  render(
    <DialStateBanner
      check={{ kind: 'ready', preflight: p }}
      confirmed={false}
      onConfirmedChange={vi.fn()}
      attestation={null}
      onAttestationChange={onAttestationChange}
      onReset={vi.fn()}
    />,
  );
  return onAttestationChange;
}

describe('the dial check and a call guard', () => {
  it('says why a call is outside calling hours, in our words', () => {
    renderBanner(
      preflight({
        guard: guard({
          recipientLocalTime: '8:05 p.m.',
          recipientTimeZone: 'America/New_York',
          windowStart: '8:00 a.m.',
          windowEnd: '8:00 p.m.',
        }),
      }),
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Outside calling hours');
    expect(alert.textContent).toContain("It's 8:05 p.m. for this person.");
    expect(alert.textContent).not.toContain('the server words');
    expect(screen.queryByLabelText("I'm authorized to call this number")).toBeNull();
  });

  it('says the number had 3 call attempts today', () => {
    renderBanner(preflight({ guard: guard({ code: 'daily_call_cap' }) }));
    expect(screen.getByRole('alert').textContent).toContain('3 call attempts in the last 24 hours');
  });

  it('asks for a reason instead of the authorized checkbox, and reports the choice', () => {
    const onChange = renderBanner(
      preflight({
        guard: guard({
          code: 'us_call_confirmation_required',
          attestations: ['recipient_requested', 'business_line'],
        }),
      }),
    );
    expect(screen.queryByLabelText("I'm authorized to call this number")).toBeNull();
    expect(screen.getByLabelText('The person asked me to call')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('This is a business line'));
    expect(onChange).toHaveBeenCalledWith('business_line');
  });

  it('keeps the authorized checkbox when no guard speaks', () => {
    renderBanner(preflight({}));
    expect(screen.getByLabelText("I'm authorized to call this number")).toBeTruthy();
  });
});

describe('the dial check when calling cannot start', () => {
  const props = {
    confirmed: false,
    onConfirmedChange: vi.fn(),
    attestation: null,
    onAttestationChange: vi.fn(),
    onReset: vi.fn(),
  };

  it('says calling is paused, with no setup link', () => {
    render(<DialStateBanner check={{ kind: 'paused' }} {...props} />);
    expect(screen.getByText(VOICE_PAUSED_COPY)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('links to the connectors when calling is not set up', () => {
    render(<DialStateBanner check={{ kind: 'setup' }} {...props} />);
    expect(screen.getByRole('link').textContent).toBe('Open connectors');
  });

  it('asks for a number instead when the edition provides numbers', () => {
    editions.list = [{ name: 'cloud', providesNumbers: true }];
    render(<DialStateBanner check={{ kind: 'setup' }} {...props} />);
    expect(screen.getByText('Calling is not set up. Get a number to place calls.')).toBeTruthy();
    expect(screen.getByRole('link').textContent).toBe('Get a number');
  });
});
