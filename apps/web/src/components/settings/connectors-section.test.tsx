// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeskExtension } from '../../extensions';
import type { Me } from '../../lib/api';
import type { Connectors } from '../../lib/connectors';
import type { Setup } from '../../lib/setup';
import { ConnectorsSection, GET_NUMBER_COPY, MANAGED_COPY } from './connectors-section';

// The reveal animation measures layout, which jsdom does not have.
vi.mock('@knoqra/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));

/** The router's Link as a plain anchor, with the href it would navigate to. */
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  Link: ({ to, hash, children }: { to: string; hash?: string; children: ReactNode }) => (
    <a href={`${to}${hash ? `#${hash}` : ''}`}>{children}</a>
  ),
}));

// The open-source build has no extensions; KNOQRA Cloud's sets `providesNumbers`. Each test picks.
const editions = vi.hoisted(() => ({ list: [] as DeskExtension[] }));
vi.mock('../../extensions', () => ({
  deskExtensions: () => editions.list,
  deskSlot: (slot: keyof DeskExtension) =>
    editions.list.find((extension) => extension[slot])?.[slot] ?? null,
}));

const data = vi.hoisted(() => ({
  connectors: undefined as Connectors | undefined,
  credentialSource: null as Setup['credentialSource'],
}));
vi.mock('../../lib/connectors', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/connectors')>()),
  useConnectors: () => ({ data: data.connectors, isPending: false, isError: false }),
  useCheckConnector: () => ({ isPending: false, mutate: vi.fn() }),
  useDisconnectConnector: () => ({ isPending: false, mutate: vi.fn() }),
  useSaveConnector: () => ({ isPending: false, isError: false, mutate: vi.fn() }),
}));
// The workspace's line as the setup reports it, through the real rule (`phoneLine`).
vi.mock('../../lib/setup', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/setup')>();
  return {
    ...actual,
    usePhoneLine: () => ({ line: actual.phoneLine(data.credentialSource), pending: false }),
  };
});

afterEach(() => {
  cleanup();
  data.connectors = undefined;
  data.credentialSource = null;
  editions.list = [];
});

const OWNER = { organization: { role: 'owner' } } as Me;
const MEMBER = { organization: { role: 'member' } } as Me;
const cloud: DeskExtension = { name: 'cloud', providesNumbers: true };

const TELNYX: Connectors['providers'][number] = {
  id: 'telnyx',
  label: 'Telnyx',
  capabilities: {
    voice: true,
    numbers: true,
    purchase: true,
    balance: true,
    usage: true,
    messaging: true,
  },
  liveVerified: true,
  fields: [],
};

/** No "connect a provider" in any form, nor the provider's name. */
function expectNoProvider() {
  expect(screen.queryByRole('button', { name: /^Connect / })).toBeNull();
  expect(screen.queryByText('Telnyx')).toBeNull();
  expect(screen.queryByText(/ending ••••/)).toBeNull();
  expect(screen.queryByText(/Connect the telephony provider/)).toBeNull();
  expect(document.body.textContent).not.toMatch(/connect (a|your)( phone)? provider/i);
}

describe('ConnectorsSection in the open-source build', () => {
  it('offers to connect a provider when the workspace has none', () => {
    data.connectors = { providers: [TELNYX], connection: null, managed: false };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.getByRole('button', { name: 'Connect Telnyx' })).toBeTruthy();
    expect(screen.getByText(/Connect the telephony provider/)).toBeTruthy();
    expect(screen.queryByText(MANAGED_COPY)).toBeNull();
    expect(screen.queryByText(GET_NUMBER_COPY)).toBeNull();
  });

  it('shows no provider, key or connect button for a connection the edition manages', () => {
    data.connectors = { providers: [TELNYX], connection: null, managed: true };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.getByText(MANAGED_COPY)).toBeTruthy();
    expectNoProvider();
  });
});

describe('ConnectorsSection where the edition provides numbers', () => {
  it('points a workspace without a number to getting one, never to a provider', () => {
    editions.list = [cloud];
    data.connectors = { providers: [TELNYX], connection: null, managed: false };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.getByText(GET_NUMBER_COPY)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Get a KNOQRA number' }).getAttribute('href')).toBe(
      '/numbers#get-a-number',
    );
    expect(
      screen.getByText('Calls and texts in this workspace run on numbers from KNOQRA.'),
    ).toBeTruthy();
    expectNoProvider();
  });

  it('tells a member to ask, without a link they cannot use', () => {
    editions.list = [cloud];
    data.connectors = { providers: [TELNYX], connection: null, managed: false };
    render(<ConnectorsSection me={MEMBER} />);
    expect(screen.getByText('Ask an owner or admin to get one.')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expectNoProvider();
  });

  it('sends a workspace on KNOQRA numbers to the Numbers page', () => {
    editions.list = [cloud];
    data.credentialSource = 'managed';
    data.connectors = { providers: [TELNYX], connection: null, managed: true };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.getByText(MANAGED_COPY)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Numbers' }).getAttribute('href')).toBe(
      '/numbers',
    );
    expectNoProvider();
  });

  it('shows a connection the workspace already has, to check or remove, never to save again', () => {
    editions.list = [cloud];
    data.credentialSource = 'own';
    data.connectors = {
      providers: [TELNYX, { ...TELNYX, id: 'plivo', label: 'Plivo' }],
      connection: {
        provider: 'telnyx',
        last4: '1234',
        accountId: null,
        connectionId: '42',
        callerIdE164: null,
        webhook: { events: '/webhooks/telnyx', answer: null, absolute: false, ownKey: false },
        check: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      managed: false,
    };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.getByRole('button', { name: 'Disconnect Telnyx' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check now' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(Connect|Update) / })).toBeNull();
    // No card for a provider it could connect instead.
    expect(screen.queryByText('Plivo')).toBeNull();
    expect(screen.queryByText(GET_NUMBER_COPY)).toBeNull();
  });

  it('offers no provider form when the workspace has no connection left', () => {
    editions.list = [cloud];
    data.credentialSource = 'own';
    data.connectors = { providers: [TELNYX], connection: null, managed: false };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.queryByRole('button', { name: /^(Connect|Update) / })).toBeNull();
  });
});
