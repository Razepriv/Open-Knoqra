// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../../lib/calls';

const session = vi.hoisted(() => ({
  elsewhere: true,
  current: null as unknown,
  lineEndedAt: null,
  mute: { muted: false, toggle: vi.fn() },
  hangup: vi.fn(),
  sendDigits: vi.fn(),
}));
vi.mock('./call-session', () => ({ useCallSession: () => session }));
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  useRouterState: () => '/inbox',
  Link: ({ children }: { children: React.ReactNode }) => <a href="/calls">{children}</a>,
}));

import { CallDock } from './call-dock';
import { ELSEWHERE_COPY, LiveCallPanel } from './live-call-panel';

const callIn = (state: string) =>
  ({
    id: 'cl_1',
    state,
    direction: 'outbound',
    fromE164: '+12025550100',
    toE164: '+12025550123',
    contact: null,
    answeredAt: null,
    endedAt: null,
    outcome: null,
    hangupCause: null,
    cutOff: null,
  }) as unknown as Call;

function show(state: string, elsewhere: boolean, view: 'panel' | 'dock') {
  const call = callIn(state);
  session.elsewhere = elsewhere;
  session.current = call;
  render(view === 'panel' ? <LiveCallPanel call={call} /> : <CallDock />);
}

afterEach(cleanup);

describe.each(['panel', 'dock'] as const)('the %s of a live call', (view) => {
  it('offers Mute and Hang up when the call runs here', () => {
    show('connected', false, view);
    expect(screen.getByRole('button', { name: 'Mute' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy();
  });

  it('offers neither, and says where the call is, when it runs elsewhere', () => {
    show('connected', true, view);
    expect(screen.queryByRole('button', { name: 'Mute' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hang up' })).toBeNull();
    expect(
      screen.getByText(view === 'panel' ? ELSEWHERE_COPY : 'On another device or tab'),
    ).toBeTruthy();
  });

  it('can still cancel a call elsewhere that nobody has answered', () => {
    show('ringing', true, view);
    expect(screen.queryByRole('button', { name: 'Mute' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy();
  });
});
