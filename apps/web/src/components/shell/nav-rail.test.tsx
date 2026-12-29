// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Briefcase, Building2 } from 'lucide-react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NavItem } from '../../lib/nav-items';
import { NavRail } from './nav-rail';

const state = vi.hoisted(() => ({
  pathname: '/',
  editionPages: [] as NavItem[],
}));
vi.mock('../../extensions', () => ({ extensionNavItems: () => state.editionPages }));
vi.mock('../../lib/missed-calls', () => ({ useMissedCount: () => 0 }));
vi.mock('../brand', () => ({ BrandMark: () => null }));
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
    select({ location: { pathname: state.pathname } }),
  Link: ({
    to,
    children,
    onClick,
    ...rest
  }: {
    to: string;
    children: ReactNode;
    onClick?: () => void;
    [key: string]: unknown;
  }) => createElement('a', { href: to, onClick, ...rest }, children),
}));

const CLOUD_PAGES: NavItem[] = [
  { label: 'Companies', to: '/companies', icon: Building2 },
  { label: 'Deals', to: '/deals', icon: Briefcase },
];

afterEach(() => {
  cleanup();
  state.pathname = '/';
  state.editionPages = [];
  vi.unstubAllGlobals();
});

/** A window whose width can cross 1024px during a test. */
function resizableWindow() {
  let wide = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query === '(min-width: 1024px)' && wide;
    },
    media: query,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  }));
  return {
    grow() {
      wide = true;
      act(() => {
        for (const fn of listeners) fn();
      });
    },
  };
}

const rail = () => screen.getByRole('navigation', { name: 'Primary' });
const more = () => within(rail()).getByRole('button', { name: 'More' });

describe('the rail without edition pages', () => {
  it('lists every page and Settings in the column, and keeps seven places on the bar', () => {
    render(<NavRail />);
    const links = within(rail()).getAllByRole('link');
    expect(links.map((l) => l.getAttribute('aria-label'))).toEqual([
      'Today',
      'Inbox',
      'Calls',
      'Contacts',
      'Usage',
      'Numbers',
      'Power dialer',
      'Settings',
    ]);
    // The bar: the six core pages, and More with the other two.
    const wideOnly = links.filter((l) => l.className.includes('max-lg:hidden'));
    expect(wideOnly.map((l) => l.getAttribute('aria-label'))).toEqual(['Power dialer', 'Settings']);
    fireEvent.click(more());
    const sheet = screen.getByRole('dialog', { name: 'More' });
    expect(
      within(sheet)
        .getAllByRole('link')
        .map((l) => l.getAttribute('href')),
    ).toEqual(['/dialer', '/settings']);
  });
});

describe('the rail with an edition’s own pages', () => {
  it('shows them in the column from 1024px, and a More button in their place on the bar', () => {
    state.editionPages = CLOUD_PAGES;
    render(<NavRail />);
    const byName = (name: string) => within(rail()).getByRole('link', { name });
    // From 1024px: the pages, the edition's pages and Settings, as before.
    for (const name of ['Companies', 'Deals', 'Settings']) {
      expect(byName(name).className).toContain('max-lg:hidden');
    }
    // Below 1024px: More takes the seventh place, so the bar keeps seven items.
    expect(more().className).toContain('lg:hidden');
    expect(more().className).toContain('size-11');
    expect(more().getAttribute('aria-haspopup')).toBe('dialog');
    expect(more().getAttribute('aria-expanded')).toBe('false');
    const order = [...rail().querySelectorAll('a, button')].map((el) =>
      el.getAttribute('aria-label'),
    );
    expect(order.indexOf('More')).toBe(order.indexOf('Settings') + 1);
  });

  it('opens a sheet listing the edition’s pages and Settings, at a full tap size', async () => {
    state.editionPages = CLOUD_PAGES;
    render(<NavRail />);
    const button = more();
    button.focus();
    fireEvent.click(button);
    const sheet = screen.getByRole('dialog', { name: 'More' });
    const links = within(sheet).getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual([
      'Power dialer',
      'Companies',
      'Deals',
      'Settings',
    ]);
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      '/dialer',
      '/companies',
      '/deals',
      '/settings',
    ]);
    for (const link of links) expect(link.className).toContain('min-h-11');
    expect(within(sheet).getByRole('button', { name: 'Close More' }).className).toContain(
      'size-11',
    );
    expect(button.getAttribute('aria-expanded')).toBe('true');
    // The page behind the open sheet is hidden from screen readers until it closes.
    expect(screen.queryByRole('navigation', { name: 'Primary' })).toBeNull();
    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('closes when a page is chosen', () => {
    state.editionPages = CLOUD_PAGES;
    render(<NavRail />);
    fireEvent.click(more());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('link', { name: 'Deals' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes when the window grows wide enough for the column, where More is gone', async () => {
    state.editionPages = CLOUD_PAGES;
    state.pathname = '/companies';
    const window = resizableWindow();
    render(<NavRail />);
    more().focus();
    fireEvent.click(more());
    expect(screen.getByRole('dialog', { name: 'More' })).toBeTruthy();
    window.grow();
    expect(screen.queryByRole('dialog')).toBeNull();
    // Focus goes to the column's link for this page, not to More, which the column hides.
    const companies = within(rail()).getByRole('link', { name: 'Companies' });
    await waitFor(() => expect(document.activeElement).toBe(companies));
  });

  it('puts focus on Settings when the column has no link for this page', async () => {
    state.editionPages = CLOUD_PAGES;
    state.pathname = '/setup';
    const window = resizableWindow();
    render(<NavRail />);
    more().focus();
    fireEvent.click(more());
    window.grow();
    const settings = within(rail()).getByRole('link', { name: 'Settings' });
    await waitFor(() => expect(document.activeElement).toBe(settings));
  });

  it('marks More and the open page while one of its pages is open', () => {
    state.editionPages = CLOUD_PAGES;
    state.pathname = '/companies';
    render(<NavRail />);
    expect(more().className).toContain('bg-[color:var(--pressed)]');
    fireEvent.click(more());
    const sheet = screen.getByRole('dialog', { name: 'More' });
    expect(
      within(sheet).getByRole('link', { name: 'Companies' }).getAttribute('aria-current'),
    ).toBe('page');
    expect(
      within(sheet).getByRole('link', { name: 'Deals' }).getAttribute('aria-current'),
    ).toBeNull();
  });
});
