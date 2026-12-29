// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthLayout } from './auth-layout';

vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  Link: ({ children, className }: { children: ReactNode; className?: string }) => (
    <a href="/" className={className}>
      {children}
    </a>
  ),
}));

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(cleanup);

const LEDE = 'A line that only a larger screen needs.';

function page(compactHero?: boolean) {
  return render(
    <AuthLayout
      headline="Pick up where you left off."
      lede={LEDE}
      eyebrow="From the app"
      title="Finish setting up KNOQRA"
      footer="Rather use your password?"
      compactHero={compactHero}
    >
      <button type="button">Continue</button>
    </AuthLayout>,
  );
}

describe('AuthLayout compactHero', () => {
  it('hides the lede and the channel pills on a phone, and shrinks the headline and title', () => {
    page(true);
    expect(screen.getByText(LEDE).className).toContain('max-sm:hidden');
    expect(screen.getByRole('list', { name: 'Channels' }).className).toContain('max-sm:hidden');
    expect(screen.getByRole('heading', { level: 1 }).className).toContain('max-sm:text-[28px]');
    expect(screen.getByRole('heading', { level: 2 }).className).toContain('max-sm:text-[24px]');
  });

  it('keeps the brand row and the Powered by KNOQRA link', () => {
    page(true);
    expect(screen.getByRole('link', { name: /^Powered by KNOQRA/ })).toBeTruthy();
    expect(screen.getAllByText(/KNOQRA/).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: /^Powered by KNOQRA/ }).className).not.toMatch(
      /\b(sr-only|hidden|invisible|opacity-0)\b/,
    );
  });

  it('changes nothing without it', () => {
    page();
    expect(screen.getByText(LEDE).className).not.toContain('max-sm');
    expect(screen.getByRole('list', { name: 'Channels' }).className).not.toContain('max-sm');
    expect(screen.getByRole('heading', { level: 1 }).className).not.toContain('max-sm');
    expect(screen.getByRole('heading', { level: 2 }).className).not.toContain('max-sm');
  });
});
