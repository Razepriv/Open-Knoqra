// @vitest-environment jsdom
import { evaluateSetupChecks, type SetupFacts } from '@knoqra/core';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import { SETUP_STEPS, type Setup } from '../../lib/setup';

const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({
  deskExtensions: () => editions.list,
  deskSlot: (slot: keyof DeskExtension) =>
    editions.list.find((extension) => extension[slot])?.[slot] ?? null,
}));
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
const mic = vi.hoisted(() => ({ state: 'prompt' as string }));
vi.mock('../../lib/mic-permission', () => ({
  useMicPermission: () => ({ state: mic.state, request: vi.fn() }),
}));
const senders = vi.hoisted(() => ({
  items: undefined as undefined | { channel: string; holdsEverySend?: boolean }[],
}));
vi.mock('../../lib/inbox', () => ({
  useSenders: () => ({ data: senders.items ? { items: senders.items } : undefined }),
}));

import { SetupChecks } from './setup-checks';

afterEach(() => {
  cleanup();
  editions.list = [];
  senders.items = undefined;
  mic.state = 'prompt';
});

const FACTS: SetupFacts = {
  provider: 'none',
  credentialStored: false,
  credentialPaused: false,
  lastPoll: null,
  numbersSynced: 0,
  assignedForCalls: false,
  webhookKeyConfigured: false,
  lastWebhookAt: null,
  tenDlc: 'none',
  whatsapp: 'none',
};

const setup = (credentialSource: Setup['credentialSource']): Setup => ({
  credentialSource,
  steps: SETUP_STEPS.map((id) => ({ id, done: false })),
  currentStep: SETUP_STEPS[0] ?? null,
  lastStep: null,
  dismissedAt: null,
  completedAt: null,
  checks: evaluateSetupChecks(FACTS) as Setup['checks'],
});

const cloud: DeskExtension = { name: 'cloud', providesNumbers: true };

/** A phone-sized or computer-sized screen, as the fold asks for it. */
function screenIs(phone: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: phone && query.includes('max-width: 639px'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

describe('SetupChecks for someone getting a number', () => {
  it('keeps the count and the number row, and folds the other checks away on a phone', () => {
    screenIs(true);
    editions.list = [cloud];
    render(<SetupChecks setup={setup(null)} />);
    expect(screen.getByText(/of 5 checks pass/)).toBeTruthy();
    const details = document.querySelector('details') as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(within(details).getByText('Checks for calling from a computer')).toBeTruthy();
    expect(within(details).getByText('Microphone')).toBeTruthy();
    expect(within(details).queryByText('Number assigned')).toBeNull();
    // The number row stays outside the fold.
    expect(screen.getByText('Number assigned').closest('details')).toBeNull();
  });

  it('shows every check on a computer', () => {
    screenIs(false);
    editions.list = [cloud];
    render(<SetupChecks setup={setup(null)} />);
    expect(document.querySelector('details')).toBeNull();
    expect(screen.getByText('Webhook reachable')).toBeTruthy();
    expect(screen.getByText('Microphone')).toBeTruthy();
  });

  it('does not fold anything on the other lines', () => {
    screenIs(true);
    editions.list = [];
    render(<SetupChecks setup={setup('own')} />);
    expect(document.querySelector('details')).toBeNull();
    expect(screen.getByText('Microphone')).toBeTruthy();
  });

  it('does not fold anything for a workspace that already has a KNOQRA number', () => {
    screenIs(true);
    editions.list = [cloud];
    render(<SetupChecks setup={setup('managed')} />);
    expect(document.querySelector('details')).toBeNull();
  });
});

describe('the texting check when every text is held', () => {
  it('says texts only arrive, not that other countries send', () => {
    screenIs(false);
    senders.items = [{ channel: 'sms', holdsEverySend: true }];
    render(<SetupChecks setup={setup(null)} />);
    expect(
      screen.getByText("Texts people send you arrive here. Sending texts isn't available yet."),
    ).toBeTruthy();
    expect(screen.queryByText(/Canada and other countries/)).toBeNull();
  });

  it('keeps the usual words while the answer is unknown or some text can go out', () => {
    screenIs(false);
    for (const items of [
      undefined,
      [{ channel: 'sms', holdsEverySend: false }],
      [{ channel: 'sms' }],
    ]) {
      senders.items = items;
      render(<SetupChecks setup={setup(null)} />);
      expect(screen.getByText(/Texts to Canada and other countries send/)).toBeTruthy();
      cleanup();
    }
  });
});

describe('the microphone check', () => {
  const micRow = () => {
    const title = screen.getByText('Microphone');
    const row = title.closest('li');
    if (!row) throw new Error('no microphone row');
    return within(row);
  };

  it('offers no step while the browser has not answered yet', () => {
    screenIs(false);
    mic.state = 'checking';
    render(<SetupChecks setup={setup(null)} />);
    expect(micRow().getByText('Checking microphone access.')).toBeTruthy();
    expect(micRow().queryByRole('link')).toBeNull();
  });

  it('offers Continue once the browser says it has not asked yet', () => {
    screenIs(false);
    mic.state = 'prompt';
    render(<SetupChecks setup={setup(null)} />);
    expect(micRow().getByRole('link', { name: 'Continue' })).toBeTruthy();
  });
});
