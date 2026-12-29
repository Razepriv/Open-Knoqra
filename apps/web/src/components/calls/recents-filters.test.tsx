// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../../lib/calls';

const useCalls = vi.hoisted(() => vi.fn());

vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  useCalls,
  useVoicemails: () => ({ data: [], isPending: false }),
}));
vi.mock('../../lib/api', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/api')>()),
  useMe: () => ({ data: { user: { id: 'u1' } } }),
}));
// jsdom has no layout, which the ASCII reveal measures: the tests read the markup instead.
vi.mock('@knoqra/ui', async (importActual) => ({
  ...(await importActual<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('./call-session', () => ({
  useCallSession: () => ({ openOutcome: vi.fn() }),
}));
vi.mock('./voicemail-list', async (importActual) => ({
  ...(await importActual<typeof import('./voicemail-list')>()),
  useCallBack: () => vi.fn(),
}));

import { RecentsList } from './recents-list';

const base = {
  userId: 'u1',
  outcome: null,
  contact: null,
  billableSeconds: null,
  toE164: '+12025550100',
};
const calls: Call[] = [
  {
    ...base,
    id: 'missed',
    direction: 'inbound',
    state: 'no_answer',
    answeredAt: null,
    fromE164: '+12025550111',
    createdAt: '2026-12-09T10:00:00.000Z',
  },
  {
    ...base,
    id: 'took',
    direction: 'inbound',
    state: 'completed',
    answeredAt: '2026-12-09T10:05:00.000Z',
    fromE164: '+12025550122',
    createdAt: '2026-12-09T10:04:00.000Z',
    billableSeconds: 30,
  },
  {
    ...base,
    id: 'out',
    direction: 'outbound',
    state: 'completed',
    answeredAt: '2026-12-09T10:07:00.000Z',
    fromE164: '+12025550100',
    toE164: '+12025550133',
    createdAt: '2026-12-09T10:06:00.000Z',
    billableSeconds: 45,
  },
] as unknown as Call[];

function serve() {
  useCalls.mockImplementation((direction: string) => ({
    isPending: false,
    isError: false,
    isFetchNextPageError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    data: {
      pages: [
        {
          items: calls.filter((call) => direction === 'all' || call.direction === direction),
        },
      ],
    },
  }));
}

afterEach(() => {
  cleanup();
  useCalls.mockReset();
});

const rows = () =>
  within(screen.getByRole('list', { name: 'Recent calls' })).getAllByRole('listitem');

describe('a call with no caller id', () => {
  it('says No caller ID and offers no call back', () => {
    useCalls.mockImplementation(() => ({
      isPending: false,
      isError: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      data: {
        pages: [
          {
            items: [
              { ...calls[0], id: 'hidden', fromE164: '' },
              { ...calls[1], id: 'shown' },
            ],
          },
        ],
      },
    }));
    render(<RecentsList />);
    const [hidden, shown] = rows().filter((row) => row.textContent);
    expect(within(hidden as HTMLElement).getAllByText(/No caller ID/).length).toBeGreaterThan(0);
    expect(within(hidden as HTMLElement).queryByRole('button', { name: /call back/i })).toBeNull();
    expect(within(shown as HTMLElement).getByRole('button', { name: /call back/i })).toBeTruthy();
  });
});

describe('Recents filters', () => {
  it('has All, Missed, Inbound and Outbound chips, with All showing every call', () => {
    serve();
    render(<RecentsList />);
    for (const label of ['All', 'Missed', 'Inbound', 'Outbound']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true');
    expect(rows().filter((row) => row.textContent)).toHaveLength(3);
  });

  it('asks for the right list for each chip', () => {
    serve();
    render(<RecentsList />);
    fireEvent.click(screen.getByRole('button', { name: 'Outbound' }));
    expect(useCalls).toHaveBeenLastCalledWith('outbound');
    fireEvent.click(screen.getByRole('button', { name: 'Inbound' }));
    expect(useCalls).toHaveBeenLastCalledWith('inbound');
  });

  it('shows only unanswered inbound calls under Missed, and names them Missed', () => {
    serve();
    render(<RecentsList />);
    fireEvent.click(screen.getByRole('button', { name: 'Missed' }));
    const shown = rows().filter((row) => row.textContent);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.textContent).toContain('Missed');
    expect(shown[0]?.textContent).toMatch(/555.?0111/);
  });
});
