// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copy } from '../lib/auth-errors';
import type { ConfirmEmail as Page } from './confirm-email';

const verifyEmail = vi.fn();
const invalidateQueries = vi.fn();

vi.mock('../lib/auth', () => ({
  authClient: { verifyEmail: (input: unknown) => verifyEmail(input) },
}));
vi.mock('../lib/api', () => ({ meQueryKey: ['me'] }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries }) }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) =>
    createElement('a', { href: to, className }, children),
}));

let ConfirmEmail: typeof Page;

// The first import (the UI kit) is slow under jsdom: pay it once, up front.
beforeAll(async () => {
  // The theme toggle on the page asks for the system colour scheme.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  ({ ConfirmEmail } = await import('./confirm-email'));
}, 60_000);

beforeEach(() => {
  verifyEmail.mockReset().mockResolvedValue({ data: { status: true, user: null }, error: null });
  invalidateQueries.mockReset();
});

afterEach(() => cleanup());

const confirmButton = () => screen.getByRole('button', { name: 'Confirm my email' });

describe('The page the confirmation link opens', () => {
  it('confirms nothing on its own, only when the person presses the button', async () => {
    render(createElement(ConfirmEmail, { token: 'TOKEN' }));
    // Mail services that check links load the page: that must not confirm the address.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(verifyEmail).not.toHaveBeenCalled();
    expect(screen.getByText(/only if you created this KNOQRA account/)).toBeTruthy();

    fireEvent.click(confirmButton());
    expect(await screen.findByText(copy.emailConfirmed)).toBeTruthy();
    expect(verifyEmail).toHaveBeenCalledTimes(1);
    expect(verifyEmail).toHaveBeenCalledWith({ query: { token: 'TOKEN' } });
    // The Desk reads the account again, so its prompt to confirm the address goes away.
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['me'] });
  });

  it('keeps the attribution on the page', () => {
    render(createElement(ConfirmEmail, { token: 'TOKEN' }));
    expect(screen.getByRole('link', { name: /^Powered by KNOQRA/ })).toBeTruthy();
  });

  it('says so when the link has expired, and offers no button', async () => {
    verifyEmail.mockResolvedValue({ data: null, error: { code: 'TOKEN_EXPIRED', status: 401 } });
    // The person dismissed the Desk's prompt earlier in this tab.
    window.sessionStorage.setItem('knoqra.confirm-email-dismissed', 'user-1');
    render(createElement(ConfirmEmail, { token: 'OLD' }));
    fireEvent.click(confirmButton());
    expect(await screen.findByText(copy.confirmLinkInvalid)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm my email' })).toBeNull();
    expect(invalidateQueries).not.toHaveBeenCalled();
    // The message points to the prompt for a new link, so it shows again.
    expect(window.sessionStorage.getItem('knoqra.confirm-email-dismissed')).toBeNull();
  });

  it('lets the person try again after a network failure', async () => {
    verifyEmail.mockRejectedValueOnce(new Error('offline'));
    render(createElement(ConfirmEmail, { token: 'TOKEN' }));
    fireEvent.click(confirmButton());
    expect(await screen.findByText(copy.confirmFailed)).toBeTruthy();
    fireEvent.click(confirmButton());
    expect(await screen.findByText(copy.emailConfirmed)).toBeTruthy();
  });

  it('explains a link that lost its token, without a button', () => {
    render(createElement(ConfirmEmail, { token: undefined }));
    expect(screen.getByText(copy.confirmLinkIncomplete)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm my email' })).toBeNull();
    expect(verifyEmail).not.toHaveBeenCalled();
  });
});
