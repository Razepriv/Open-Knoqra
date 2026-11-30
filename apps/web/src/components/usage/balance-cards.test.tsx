// @vitest-environment jsdom
import { evaluateSetupChecks, type SetupFacts } from '@knoqra/core';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import type { Setup } from '../../lib/setup';
import type { UsageBalance } from '../../lib/usage';
import { BalanceCards } from './balance-cards';
import { BalanceCardsSkeleton } from './usage-layout';

/*
 * The Usage page's balance row in the open-source build (no extensions) and in an edition that
 * provides numbers itself, with its data hooks stubbed.
 */

// The reveal animation measures layout, which jsdom does not have.
vi.mock('@knoqra/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));

const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({
  deskExtensions: () => editions.list,
  deskSlot: () => null,
}));

const data = vi.hoisted(() => ({
  setup: undefined as Setup | undefined,
  setupEnabled: [] as boolean[],
}));

const BALANCE: UsageBalance = {
  wallet: { availableMicros: 5_000_000, heldMicros: 0, periodSpendMicros: 0 },
  provider: null,
  spend: { outcome: 'ok', reason: 'ok' },
} as unknown as UsageBalance;

vi.mock('../../lib/usage', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/usage')>()),
  useUsageBalance: () => ({ data: BALANCE, isPending: false, isError: false }),
  useRefreshBalance: () => ({ isPending: false, isError: false, mutate: vi.fn() }),
}));
vi.mock('../../lib/setup', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/setup')>()),
  useSetup: (options?: { enabled?: boolean }) => {
    data.setupEnabled.push(options?.enabled ?? true);
    return { data: data.setup, isPending: data.setup === undefined };
  },
}));
vi.mock('../../lib/api', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/api')>()),
  useMe: () => ({ data: { organization: { role: 'owner' } } }),
}));

const facts = (credentialStored: boolean): SetupFacts => ({
  provider: credentialStored ? 'telnyx' : 'none',
  credentialStored,
  credentialPaused: false,
  lastPoll: credentialStored ? 'ok' : null,
  numbersSynced: 0,
  assignedForCalls: false,
  webhookKeyConfigured: false,
  lastWebhookAt: null,
  tenDlc: 'none',
  whatsapp: 'none',
});

const setupFor = (credentialStored: boolean, credentialSource?: Setup['credentialSource']) =>
  ({
    checks: evaluateSetupChecks(facts(credentialStored)),
    credentialSource: credentialSource ?? (credentialStored ? 'own' : null),
  }) as unknown as Setup;

const cloud: DeskExtension = { name: 'cloud', providesNumbers: true };

afterEach(() => {
  cleanup();
  editions.list = [];
  data.setup = undefined;
  data.setupEnabled = [];
});

const providerCard = () => screen.queryByLabelText('Provider balance');

describe('BalanceCards', () => {
  it('asks a workspace with no key to connect its provider in the open-source build', () => {
    data.setup = setupFor(false);
    render(<BalanceCards />);
    expect(screen.getByLabelText('Wallet')).toBeTruthy();
    expect(providerCard()).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Connect your phone provider' })).toBeTruthy();
    // The row itself does not ask for setup there: only the card's empty state does.
    expect(data.setupEnabled.slice(0, 1)).toEqual([false]);
  });

  it('leaves the provider card out where the edition provides numbers and there is no key', () => {
    editions.list = [cloud];
    data.setup = setupFor(false);
    render(<BalanceCards />);
    expect(screen.getByLabelText('Wallet')).toBeTruthy();
    expect(providerCard()).toBeNull();
    expect(screen.queryByText('Connect your phone provider')).toBeNull();
  });

  it('keeps the provider card for a workspace with its own key', () => {
    editions.list = [cloud];
    data.setup = setupFor(true);
    render(<BalanceCards />);
    expect(providerCard()).not.toBeNull();
    expect(screen.getByText('Not checked yet')).toBeTruthy();
  });

  it('leaves the provider card out for a connection the edition manages', () => {
    editions.list = [cloud];
    data.setup = setupFor(true, 'managed');
    render(<BalanceCards />);
    expect(screen.getByLabelText('Wallet')).toBeTruthy();
    expect(providerCard()).toBeNull();
  });

  it('holds the outline until the setup arrives where the edition provides numbers', () => {
    editions.list = [cloud];
    render(<BalanceCards />);
    expect(providerCard()).toBeNull();
    expect(screen.queryByLabelText('Wallet')).toBeNull();
    expect(screen.getByRole('status', { name: 'Loading wallet' })).toBeTruthy();
  });
});

describe('BalanceCardsSkeleton', () => {
  it('outlines the wallet and the provider balance in the open-source build', () => {
    render(<BalanceCardsSkeleton />);
    expect(screen.getByRole('status', { name: 'Loading provider balance' })).toBeTruthy();
  });

  it('outlines the wallet alone where the edition provides numbers', () => {
    editions.list = [cloud];
    render(<BalanceCardsSkeleton />);
    expect(screen.getByRole('status', { name: 'Loading wallet' })).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'Loading provider balance' })).toBeNull();
  });
});
