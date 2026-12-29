// @vitest-environment jsdom
import { EMERGENCY_CALL_MESSAGE } from '@knoqra/core';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Dialer as DialerComponent } from './dialer';

/*
 * The dialer's emergency rule, with its data hooks stubbed: the pre-call check answers "allowed"
 * for any number it is asked about, so only the dialer itself can keep the Call button disabled.
 */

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
    dial: vi.fn(),
    clearError: vi.fn(),
  }),
  sessionErrorCopy: () => '',
}));

vi.mock('./dial-state-banner', () => ({ DialStateBanner: () => null }));

const voiceStatus = vi.hoisted(() => ({
  data: { provider: 'telnyx', paused: false } as { provider: string; paused: boolean },
}));

vi.mock('../../lib/voice-connection', () => ({
  useVoiceStatus: () => ({ data: voiceStatus.data, isPending: false }),
}));

const contacts = vi.hoisted(() => ({
  items: [] as { id: string; displayName: string; phoneE164: string }[],
}));

vi.mock('../../lib/contacts', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/contacts')>()),
  useContacts: () => ({
    data: contacts.items.length === 0 ? undefined : { pages: [{ items: contacts.items }] },
  }),
}));

vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  usePreflight: ({ to }: { to?: string }) => ({
    data: {
      to: to ?? '',
      contact: null,
      decision: { outcome: 'allowed' },
      spend: { outcome: 'ok' },
    },
    isPlaceholderData: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

let Dialer: typeof DialerComponent;

// Loading the dialer's module tree is slow under a full parallel run: not the tests' budget.
beforeAll(async () => {
  ({ Dialer } = await import('./dialer'));
}, 60_000);

afterEach(() => {
  cleanup();
  voiceStatus.data = { provider: 'telnyx', paused: false };
  contacts.items = [];
});

const callButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Call' });

describe('Dialer and emergency numbers', () => {
  it('enables Call for an ordinary number once the check allows it', () => {
    render(<Dialer initialTo="+12025550123" />);
    expect(callButton().disabled).toBe(false);
    expect(screen.queryByText(EMERGENCY_CALL_MESSAGE)).toBeNull();
  });

  it.each(['911', '112', '+1 911', '+91 112', '988', '933'])(
    'explains why %j cannot be dialed and keeps Call disabled',
    (number) => {
      render(<Dialer initialTo={number} />);
      expect(screen.getByRole('alert').textContent).toBe(EMERGENCY_CALL_MESSAGE);
      expect(callButton().disabled).toBe(true);
    },
  );
});

describe('Dialer while calling is paused', () => {
  it('keeps Call disabled for an ordinary number', () => {
    voiceStatus.data = { provider: 'none', paused: true };
    render(<Dialer initialTo="+12025550123" />);
    expect(callButton().disabled).toBe(true);
  });
});

describe('Dialer contact suggestions', () => {
  it('leaves out short codes and sender IDs, which cannot be called', () => {
    contacts.items = [
      { id: 'ct_person', displayName: 'Amazon Rep', phoneE164: '+12025550123' },
      { id: 'ct_code', displayName: 'Amazon', phoneE164: '22395' },
      { id: 'ct_sender', displayName: 'Amazon Pay', phoneE164: 'AMAZON' },
    ];
    render(<Dialer initialTo="Amazon" />);
    const list = screen.getByRole('list', { name: 'Matching contacts' });
    expect(list.querySelectorAll('li')).toHaveLength(1);
    expect(list.textContent).toContain('Amazon Rep');
    expect(list.textContent).not.toContain('22395');
    expect(list.textContent).not.toContain('AMAZON');
  });

  it('shows no list when every match is a sender', () => {
    contacts.items = [{ id: 'ct_code', displayName: 'Amazon', phoneE164: '22395' }];
    render(<Dialer initialTo="Amazon" />);
    expect(screen.queryByRole('list', { name: 'Matching contacts' })).toBeNull();
  });
});
