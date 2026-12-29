// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectedAppsSection as Section } from './connected-apps-section';

const { load, revoke, show } = vi.hoisted(() => ({
  load: vi.fn(),
  revoke: vi.fn(),
  show: vi.fn(),
}));

vi.mock('../../lib/oauth-connect', () => ({
  loadConnectedApps: load,
  revokeConnectedApp: (id: string) => revoke(id),
}));
vi.mock('../use-toast', () => ({ useToast: () => ({ show }) }));

let ConnectedAppsSection: typeof Section;

beforeAll(async () => {
  ({ ConnectedAppsSection } = await import('./connected-apps-section'));
}, 60_000);

beforeEach(() => {
  load.mockReset();
  revoke.mockReset().mockResolvedValue(undefined);
  show.mockReset();
});
afterEach(() => cleanup());

const open = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConnectedAppsSection />
    </QueryClientProvider>,
  );
const app = (id: string, name: string) => ({ id, name, createdAt: new Date().toISOString() });

describe('Connected apps in Settings', () => {
  it('says how to connect one when there is none', async () => {
    load.mockResolvedValue([]);
    open();
    expect(await screen.findByText(/No apps connected/)).toBeTruthy();
  });

  it('removes the chosen app and reads the list again', async () => {
    load
      .mockResolvedValueOnce([app('c1', 'Claude Code'), app('c2', 'Codex')])
      .mockResolvedValue([app('c1', 'Claude Code')]);
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Codex' }));
    await waitFor(() => expect(screen.queryByText('Codex')).toBeNull());
    expect(revoke).toHaveBeenCalledWith('c2');
    expect(show).toHaveBeenCalledWith('App removed.');
    expect(screen.getByText('Claude Code')).toBeTruthy();
  });

  it('keeps the app listed and says so when removing fails', async () => {
    load.mockResolvedValue([app('c1', 'Claude Code')]);
    revoke.mockRejectedValue(new Error('delete'));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Claude Code' }));
    expect(await screen.findByText('Could not remove that app. Try again.')).toBeTruthy();
    expect(screen.getByText('Claude Code')).toBeTruthy();
    expect(show).not.toHaveBeenCalled();
  });
});
