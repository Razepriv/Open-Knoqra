// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api';
import { copy, PASSKEY_CANCELLED } from '../../lib/auth-errors';
import type { PasskeysSection as Section } from './passkeys-section';

const listPasskeys = vi.fn();
const preparePasskey = vi.fn();
const createPasskey = vi.fn();
const removePasskey = vi.fn();
const stepUpTwoFactor = vi.fn();
let supported = true;

vi.mock('../../lib/passkeys', () => ({
  passkeysKey: ['passkeys'],
  passkeysSupported: () => supported,
  listPasskeys: () => listPasskeys(),
  preparePasskey: (password: string, token?: string) => preparePasskey(password, token),
  createPasskey: (pending: unknown) => createPasskey(pending),
  removePasskey: (id: string) => removePasskey(id),
}));
vi.mock('../../lib/two-factor-step-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/two-factor-step-up')>()),
  stepUpTwoFactor: (...args: unknown[]) => stepUpTwoFactor(...args),
}));
// The reveal animation measures and draws, which jsdom cannot do.
vi.mock('@knoqra/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));

let PasskeysSection: typeof Section;

// The first import (the UI kit) is slow under jsdom: pay it once, up front.
beforeAll(async () => {
  ({ PasskeysSection } = await import('./passkeys-section'));
}, 60_000);

const PENDING = { options: { challenge: 'abc' } };

beforeEach(() => {
  supported = true;
  listPasskeys.mockReset().mockResolvedValue([]);
  preparePasskey.mockReset().mockResolvedValue({ pending: PENDING, error: null });
  createPasskey.mockReset().mockResolvedValue({ error: null });
  removePasskey.mockReset().mockResolvedValue(undefined);
  stepUpTwoFactor.mockReset().mockResolvedValue('door-token');
});

afterEach(() => cleanup());

/** The error a field shows, read through the field itself (aria-invalid and its error line). */
function fieldError(label: string): string | null {
  const input = screen.getByLabelText(label);
  if (input.getAttribute('aria-invalid') !== 'true') return null;
  return document.getElementById(`${input.id}-error`)?.textContent ?? null;
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(createElement(QueryClientProvider, { client }, createElement(PasskeysSection)));
}

async function typePassword(password = 'correct-horse-battery-staple') {
  fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
  fireEvent.change(screen.getByLabelText('Confirm your password'), {
    target: { value: password },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
}

describe('Passkeys in Settings', () => {
  it('lists the passkeys with where they were added', async () => {
    listPasskeys.mockResolvedValue([
      { id: 'pk1', name: 'Safari on macOS', createdAt: new Date().toISOString(), backedUp: true },
      { id: 'pk2', name: null, createdAt: null, backedUp: false },
    ]);
    renderSection();
    const list = await screen.findByRole('list', { name: 'Your passkeys' });
    expect(list.textContent).toContain('Safari on macOS');
    expect(list.textContent).toContain('Synced');
    expect(screen.getByRole('button', { name: 'Remove passkey Passkey' })).toBeTruthy();
  });

  it('adds one in two steps: the password, then the device from a click', async () => {
    renderSection();
    expect(await screen.findByText('No passkeys yet.')).toBeTruthy();
    await typePassword();
    expect(preparePasskey).toHaveBeenCalledWith('correct-horse-battery-staple', undefined);
    // No code is asked for while the server does not ask for one.
    expect(stepUpTwoFactor).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Two-factor code')).toBeNull();
    // The device is asked only once the person clicks again.
    expect(createPasskey).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Create the passkey' }));
    await waitFor(() => expect(createPasskey).toHaveBeenCalledWith(PENDING));
    expect(await screen.findByText('Passkey added')).toBeTruthy();
    expect(listPasskeys.mock.calls.length).toBeGreaterThan(1);
  });

  it('puts a wrong password on the password field', async () => {
    preparePasskey.mockResolvedValue({
      pending: null,
      error: { code: 'INVALID_PASSWORD', status: 400 },
    });
    renderSection();
    await typePassword('wrong');
    expect(await screen.findByText(copy.passwordIncorrect)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create the passkey' })).toBeNull();
  });

  it('explains a two-factor account must sign in with its code first', async () => {
    preparePasskey.mockResolvedValue({
      pending: null,
      error: { code: 'PASSKEY_TWO_FACTOR_REQUIRED', status: 403 },
    });
    renderSection();
    await typePassword();
    expect(await screen.findByText(copy.passkeyTwoFactorFirst)).toBeTruthy();
  });

  it('asks for a two-factor code when the server wants one, then adds the passkey with it', async () => {
    preparePasskey
      .mockResolvedValueOnce({
        pending: null,
        error: { code: 'TWO_FACTOR_CODE_REQUIRED', status: 403 },
      })
      .mockResolvedValueOnce({ pending: PENDING, error: null });
    renderSection();
    await typePassword();
    const codeField = await screen.findByLabelText('Two-factor code');
    expect(fieldError('Two-factor code')).toBe(copy.twoFactorCodeNeeded);
    expect(fieldError('Confirm your password')).toBeNull();
    // The password stays typed: only the code is left to type.
    expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe(
      'correct-horse-battery-staple',
    );
    fireEvent.change(codeField, { target: { value: ' 123456 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(stepUpTwoFactor).toHaveBeenCalledWith(
        'add-passkey',
        'correct-horse-battery-staple',
        '123456',
      ),
    );
    expect(preparePasskey).toHaveBeenLastCalledWith('correct-horse-battery-staple', 'door-token');
    fireEvent.click(await screen.findByRole('button', { name: 'Create the passkey' }));
    await waitFor(() => expect(createPasskey).toHaveBeenCalledWith(PENDING));
  });

  it('puts a wrong code on the code field and keeps the password for the next code', async () => {
    preparePasskey.mockResolvedValue({
      pending: null,
      error: { code: 'TWO_FACTOR_CODE_REQUIRED', status: 403 },
    });
    stepUpTwoFactor.mockRejectedValue(
      new ApiError(400, 'That code is not right. Try again.', 'invalid_two_factor_code'),
    );
    renderSection();
    await typePassword();
    fireEvent.change(await screen.findByLabelText('Two-factor code'), {
      target: { value: '000000' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(fieldError('Two-factor code')).toBe('That code is not right. Try again.'),
    );
    expect(fieldError('Confirm your password')).toBeNull();
    expect(preparePasskey).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe(
      'correct-horse-battery-staple',
    );
    expect((screen.getByLabelText('Two-factor code') as HTMLInputElement).value).toBe('');
  });

  it('puts a wrong password on the password field at the code step, and clears it', async () => {
    preparePasskey.mockResolvedValue({
      pending: null,
      error: { code: 'TWO_FACTOR_CODE_REQUIRED', status: 403 },
    });
    stepUpTwoFactor.mockRejectedValue(new ApiError(400, 'Password not right', 'invalid_password'));
    renderSection();
    await typePassword();
    fireEvent.change(await screen.findByLabelText('Two-factor code'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(fieldError('Confirm your password')).toBe(copy.passwordIncorrect));
    await waitFor(() =>
      expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe(''),
    );
  });

  it('asks for the code before sending anything when the code field is empty', async () => {
    preparePasskey.mockResolvedValue({
      pending: null,
      error: { code: 'TWO_FACTOR_CODE_REQUIRED', status: 403 },
    });
    renderSection();
    await typePassword();
    await screen.findByLabelText('Two-factor code');
    preparePasskey.mockClear();
    // A wrong code first, so the empty-field message below is the form's own, not the server's.
    stepUpTwoFactor.mockRejectedValueOnce(
      new ApiError(400, 'That code is not right. Try again.', 'invalid_two_factor_code'),
    );
    fireEvent.change(screen.getByLabelText('Two-factor code'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(fieldError('Two-factor code')).toBe('That code is not right. Try again.'),
    );
    stepUpTwoFactor.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(fieldError('Two-factor code')).toBe(copy.twoFactorCodeNeeded));
    expect(stepUpTwoFactor).not.toHaveBeenCalled();
    expect(preparePasskey).not.toHaveBeenCalled();
  });

  it('says to sign in again when the code step finds the sign-in too old, and clears the password', async () => {
    preparePasskey.mockResolvedValue({
      pending: null,
      error: { code: 'TWO_FACTOR_CODE_REQUIRED', status: 403 },
    });
    stepUpTwoFactor.mockRejectedValue(new ApiError(403, 'Sign in again', 'session_not_fresh'));
    renderSection();
    await typePassword();
    fireEvent.change(await screen.findByLabelText('Two-factor code'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText(copy.passkeyNotFresh)).toBeTruthy();
    expect(preparePasskey).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe(''),
    );
  });

  it('says to sign in again, without a code field, when the session is too old', async () => {
    preparePasskey.mockResolvedValue({
      pending: null,
      error: { code: 'SESSION_NOT_FRESH', status: 403 },
    });
    renderSection();
    await typePassword();
    expect(await screen.findByText(copy.passkeyNotFresh)).toBeTruthy();
    expect(screen.queryByLabelText('Two-factor code')).toBeNull();
    expect(stepUpTwoFactor).not.toHaveBeenCalled();
  });

  it('goes back to the password when the person closes the device prompt', async () => {
    createPasskey.mockResolvedValue({ error: { code: PASSKEY_CANCELLED } });
    renderSection();
    await typePassword();
    fireEvent.click(await screen.findByRole('button', { name: 'Create the passkey' }));
    expect(await screen.findByText(copy.passkeyAddCancelled)).toBeTruthy();
    expect(screen.getByLabelText('Confirm your password')).toBeTruthy();
  });

  it('removes a passkey', async () => {
    listPasskeys.mockResolvedValue([{ id: 'pk1', name: 'Chrome on Windows' }]);
    renderSection();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Remove passkey Chrome on Windows' }),
    );
    await waitFor(() => expect(removePasskey).toHaveBeenCalledWith('pk1'));
    expect(await screen.findByText('Passkey removed')).toBeTruthy();
  });

  it('says so when the browser cannot make passkeys', async () => {
    supported = false;
    renderSection();
    expect(await screen.findByText(/This browser can't make passkeys/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).toBeNull();
  });
});
