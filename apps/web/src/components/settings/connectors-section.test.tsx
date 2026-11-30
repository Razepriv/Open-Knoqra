// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '../../lib/api';
import type { Connectors } from '../../lib/connectors';
import { ConnectorsSection, MANAGED_COPY } from './connectors-section';

// The reveal animation measures layout, which jsdom does not have.
vi.mock('@knoqra/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));

const data = vi.hoisted(() => ({ connectors: undefined as Connectors | undefined }));
vi.mock('../../lib/connectors', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/connectors')>()),
  useConnectors: () => ({ data: data.connectors, isPending: false, isError: false }),
  useCheckConnector: () => ({ isPending: false, mutate: vi.fn() }),
  useDisconnectConnector: () => ({ isPending: false, mutate: vi.fn() }),
  useSaveConnector: () => ({ isPending: false, isError: false, mutate: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  data.connectors = undefined;
});

const OWNER = { organization: { role: 'owner' } } as Me;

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

describe('ConnectorsSection', () => {
  it('offers to connect a provider when the workspace has none', () => {
    data.connectors = { providers: [TELNYX], connection: null, managed: false };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.getByRole('button', { name: 'Connect Telnyx' })).toBeTruthy();
    expect(screen.queryByText(MANAGED_COPY)).toBeNull();
  });

  it('shows no provider, key or connect button for a connection the edition manages', () => {
    data.connectors = { providers: [TELNYX], connection: null, managed: true };
    render(<ConnectorsSection me={OWNER} />);
    expect(screen.getByText(MANAGED_COPY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Connect Telnyx' })).toBeNull();
    expect(screen.queryByText('Telnyx')).toBeNull();
    expect(screen.queryByText(/ending ••••/)).toBeNull();
  });
});
