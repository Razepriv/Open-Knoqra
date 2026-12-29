// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copy } from '../lib/auth-errors';
import type { ConfirmEmailBanner as Banner } from './confirm-email-banner';

const EMAIL = 'ana@example.test';
const sendVerificationEmail = vi.fn();
const invalidateQueries = vi.fn();
let me: { data?: { user: { id: string; email: string; emailConfirmationNeeded: boolean } } };

vi.mock('../lib/auth', () => ({
  authClient: { sendVerificationEmail: (body: unknown) => sendVerificationEmail(body) },
}));
vi.mock('../lib/api', () => ({ meQueryKey: ['me'], useMe: () => me }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries }) }));

let ConfirmEmailBanner: typeof Banner;

// The first import and the first render are slow under jsdom: pay them once, up front.
beforeAll(async () => {
  ({ ConfirmEmailBanner } = await import('./confirm-email-banner'));
  me = {};
  render(createElement(ConfirmEmailBanner));
  cleanup();
}, 60_000);

function signedInAs(id: string, emailConfirmationNeeded: boolean) {
  me = { data: { user: { id, email: EMAIL, emailConfirmationNeeded } } };
}

beforeEach(() => {
  signedInAs('user-1', true);
  sendVerificationEmail.mockReset().mockResolvedValue({ data: { status: true }, error: null });
  invalidateQueries.mockReset();
  window.sessionStorage.clear();
});

afterEach(() => cleanup());

const sendButton = () => screen.queryByRole('button', { name: 'Send a confirmation email' });
const SENT = `We sent a link to ${EMAIL}. Open it to confirm your address.`;
/** The notice's message, whole: the address sits in an element of its own. */
const sentMessage = () =>
  screen.findByText((_, element) => element?.tagName === 'P' && element.textContent === SENT);

/** The banner inside the page's main, as AppShell draws it. */
function renderInShell() {
  return render(
    createElement(
      'div',
      null,
      createElement(ConfirmEmailBanner),
      createElement('main', { id: 'main', tabIndex: -1 }, 'Page'),
    ),
  );
}

describe('The prompt to confirm the email address', () => {
  it('asks a signed-in person whose address is not confirmed, and mails a fresh link', async () => {
    render(createElement(ConfirmEmailBanner));
    expect(screen.getByText(copy.confirmEmailPrompt)).toBeTruthy();

    const button = sendButton() as HTMLElement;
    button.focus();
    fireEvent.click(button);
    const sent = await sentMessage();
    expect(sendVerificationEmail).toHaveBeenCalledTimes(1);
    expect(sendVerificationEmail).toHaveBeenCalledWith({ email: EMAIL });
    expect(sendButton()).toBeNull();
    // The pressed button is gone: focus moves to the message, not to the page body.
    await vi.waitFor(() => expect(document.activeElement).toBe(sent));
    // A long address may break anywhere, so the notice fits a phone screen.
    expect(screen.getByText(EMAIL).className).toContain('break-all');
  });

  it('shows nothing once the address is confirmed, or before the account has loaded', () => {
    signedInAs('user-1', false);
    const { rerender } = render(createElement(ConfirmEmailBanner));
    expect(screen.queryByText(copy.confirmEmailPrompt)).toBeNull();
    expect(sendButton()).toBeNull();

    me = {};
    rerender(createElement(ConfirmEmailBanner));
    expect(screen.queryByText(copy.confirmEmailPrompt)).toBeNull();
  });

  it('says to wait when too many links were asked for', async () => {
    sendVerificationEmail.mockResolvedValue({
      data: null,
      error: { status: 429, code: 'RATE_LIMITED', message: 'Too many requests' },
    });
    render(createElement(ConfirmEmailBanner));
    fireEvent.click(sendButton() as HTMLElement);
    expect(await screen.findByText(copy.tooManyAttempts)).toBeTruthy();
    // The person can ask again after the wait.
    expect(sendButton()).toBeTruthy();
  });

  it.each([
    [
      'the server fails',
      () => sendVerificationEmail.mockResolvedValue({ data: null, error: { status: 500 } }),
    ],
    [
      'the request never gets an answer',
      () => sendVerificationEmail.mockRejectedValue(new TypeError('offline')),
    ],
  ])('says the link was not sent when %s', async (_, arrange) => {
    arrange();
    render(createElement(ConfirmEmailBanner));
    fireEvent.click(sendButton() as HTMLElement);
    expect(await screen.findByText(copy.confirmLinkSendFailed)).toBeTruthy();
    expect(sendButton()).toBeTruthy();
  });

  it('reads the account again when the address was confirmed in the meantime', async () => {
    sendVerificationEmail.mockResolvedValue({
      data: null,
      error: { status: 400, code: 'EMAIL_ALREADY_VERIFIED', message: 'Email is already verified' },
    });
    render(createElement(ConfirmEmailBanner));
    fireEvent.click(sendButton() as HTMLElement);
    await vi.waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['me'] }));
    expect(screen.queryByText(copy.confirmLinkSendFailed)).toBeNull();
  });

  it('stays away for the rest of the browser session once dismissed', () => {
    renderInShell();
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    // At least a 24 px target.
    expect(dismiss.className).toContain('size-6');
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(screen.queryByText(copy.confirmEmailPrompt)).toBeNull();
    // Focus goes to the page, not to the body.
    expect(document.activeElement).toBe(document.getElementById('main'));

    // A reload in the same tab: still dismissed.
    cleanup();
    render(createElement(ConfirmEmailBanner));
    expect(screen.queryByText(copy.confirmEmailPrompt)).toBeNull();

    // Someone else signing in on this tab still sees their own prompt.
    cleanup();
    signedInAs('user-2', true);
    render(createElement(ConfirmEmailBanner));
    expect(screen.getByText(copy.confirmEmailPrompt)).toBeTruthy();
  });

  it('comes back in this tab when an expired link sends the person to it', async () => {
    render(createElement(ConfirmEmailBanner));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    cleanup();
    const { showConfirmPromptAgain } = await import('../lib/confirm-prompt');
    showConfirmPromptAgain();
    render(createElement(ConfirmEmailBanner));
    expect(screen.getByText(copy.confirmEmailPrompt)).toBeTruthy();
  });

  it('still shows when the browser keeps no session storage', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    try {
      render(createElement(ConfirmEmailBanner));
      expect(screen.getByText(copy.confirmEmailPrompt)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(screen.queryByText(copy.confirmEmailPrompt)).toBeNull();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });
});
