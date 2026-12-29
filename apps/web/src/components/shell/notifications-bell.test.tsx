// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppNotification } from '../../lib/notifications';

const feed = vi.hoisted(() => ({ items: [] as unknown[] }));
const read = vi.hoisted(() => vi.fn());
const extension = vi.hoisted(() => ({ link: null as null | ((item: unknown) => unknown) }));

vi.mock('../../extensions', () => ({ deskSlot: () => extension.link }));
vi.mock('@knoqra/ui', async (importActual) => ({
  ...(await importActual<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../lib/notifications', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/notifications')>()),
  useNotifications: () => ({
    data: { items: feed.items, unreadCount: feed.items.length },
    isError: false,
    isPending: false,
  }),
  useMarkRead: () => ({ mutate: read }),
  useMarkAllRead: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  Link: ({
    to,
    params,
    search,
    hash,
    children,
    onClick,
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
    children: ReactNode;
    onClick?: () => void;
  }) => {
    const path = Object.entries(params ?? {}).reduce((p, [k, v]) => p.replace(`$${k}`, v), to);
    const query = search ? `?${new URLSearchParams(search)}` : '';
    return (
      <a
        href={`${path}${query}${hash ? `#${hash}` : ''}`}
        onClick={(event) => {
          event.preventDefault();
          onClick?.();
        }}
      >
        {children}
      </a>
    );
  },
}));

import { NotificationsBell } from './notifications-bell';

const note = (refType: string | null, refId: string | null): AppNotification => ({
  id: `nt_${refType}`,
  kind: 'system',
  title: `About ${refType}`,
  body: null,
  refType,
  refId,
  readAt: null,
  createdAt: '2026-12-22T10:00:00.000Z',
});

function openWith(item: AppNotification) {
  feed.items = [item];
  render(<NotificationsBell />);
  fireEvent.click(screen.getByRole('button', { name: /^Notifications/ }));
  return within(screen.getByRole('dialog', { name: 'Notifications' }));
}

afterEach(() => {
  cleanup();
  read.mockReset();
  extension.link = null;
});

describe('a notification in the bell', () => {
  it.each([
    ['task', 'tk_1', '/tasks'],
    ['call', 'cl_1', '/calls'],
    ['call_blocked', null, '/calls'],
    ['conversation', 'cv_1', '/inbox?thread=cv_1'],
    ['contact', 'ct_1', '/contacts/ct_1'],
  ])('about a %s opens it, and is marked read', (refType, refId, href) => {
    const panel = openWith(note(refType, refId));
    const link = panel.getByRole('link', { name: new RegExp(`About ${refType}`) });
    expect(link.getAttribute('href')).toBe(href);
    fireEvent.click(link);
    expect(read).toHaveBeenCalledWith(`nt_${refType}`, expect.anything());
  });

  it("asks the edition for its own kinds' pages", () => {
    extension.link = (item) =>
      (item as AppNotification).refType === 'seat' ? { to: '/settings', hash: 'team' } : null;
    const panel = openWith(note('seat', 'org_1'));
    expect(panel.getByRole('link', { name: /About seat/ }).getAttribute('href')).toBe(
      '/settings#team',
    );
  });

  it.each([
    ['something_new', 'x_1'],
    ['conversation', null],
    [null, null],
  ])('that opens nothing (%s, %s) is plain text, not a control', (refType, refId) => {
    const panel = openWith(note(refType, refId));
    expect(panel.getByText(`About ${refType}`)).toBeTruthy();
    expect(panel.queryByRole('link')).toBeNull();
    expect(panel.queryByRole('button', { name: /About/ })).toBeNull();
  });
});
