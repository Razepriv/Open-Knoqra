// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api';
import type { DeleteAccountSection as Section } from './delete-account-section';

const deleteAccount = vi.fn();
const navigate = vi.fn();
const clear = vi.fn();
const signOut = vi.fn();

vi.mock('../../lib/account', () => ({
  deleteAccount: (p: string, c?: string) => deleteAccount(p, c),
}));
vi.mock('../../lib/auth', () => ({ authClient: { signOut: () => signOut() } }));
vi.mock('../../lib/theme', () => ({ applyTheme: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ clear }) }));

let DeleteAccountSection: typeof Section;

// The first import (the UI kit) is slow under jsdom: pay it once, up front.
beforeAll(async () => {
  ({ DeleteAccountSection } = await import('./delete-account-section'));
}, 60_000);

beforeEach(() => {
  deleteAccount.mockReset().mockResolvedValue(undefined);
  navigate.mockReset().mockResolvedValue(undefined);
  clear.mockReset();
  signOut.mockReset().mockResolvedValue({ error: null });
});

afterEach(() => cleanup());

function open() {
  render(createElement(DeleteAccountSection));
  fireEvent.click(screen.getByRole('button', { name: 'Delete account…' }));
}

const passwordField = () => screen.getByLabelText('Confirm your password');
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));

describe('Delete account in Settings', () => {
  it('asks for a second step and the password before deleting', async () => {
    render(createElement(DeleteAccountSection));
    expect(screen.queryByLabelText('Confirm your password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete account…' }));
    confirm();
    expect(await screen.findByText('Enter your password.')).toBeTruthy();
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it('deletes, clears this browser and goes to sign-in', async () => {
    open();
    fireEvent.change(passwordField(), { target: { value: 'correct-horse-battery-staple' } });
    confirm();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/sign-in' }));
    expect(deleteAccount).toHaveBeenCalledWith('correct-horse-battery-staple', undefined);
    expect(screen.queryByLabelText('Two-factor code')).toBeNull();
    expect(clear).toHaveBeenCalled();
  });

  it('shows a wrong password on the field and stays', async () => {
    deleteAccount.mockRejectedValue(
      new ApiError(400, 'That password is not right.', 'invalid_password'),
    );
    open();
    fireEvent.change(passwordField(), { target: { value: 'wrong' } });
    confirm();
    expect(await screen.findByText('That password is not right.')).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
  });

  const CODE_NEEDED = 'Enter a code from your authenticator app, or a backup code.';
  const codeNeeded = () => new ApiError(400, CODE_NEEDED, 'invalid_two_factor_code');
  const codeField = () => screen.getByLabelText('Two-factor code') as HTMLInputElement;
  const PASSWORD = 'correct-horse-battery-staple';

  it('asks for a two-factor code only when the server does, and keeps the password', async () => {
    deleteAccount.mockRejectedValueOnce(codeNeeded()).mockResolvedValueOnce(undefined);
    open();
    // No code field up front: while the server does not ask, nothing changes.
    expect(screen.queryByLabelText('Two-factor code')).toBeNull();
    fireEvent.change(passwordField(), { target: { value: PASSWORD } });
    confirm();
    expect(await screen.findByText(CODE_NEEDED)).toBeTruthy();
    expect(deleteAccount).toHaveBeenLastCalledWith(PASSWORD, undefined);
    expect((passwordField() as HTMLInputElement).value).toBe(PASSWORD);
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.change(codeField(), { target: { value: ' 123456 ' } });
    confirm();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/sign-in' }));
    expect(deleteAccount).toHaveBeenLastCalledWith(PASSWORD, '123456');
  });

  it('keeps the password after a wrong code, and clears the code', async () => {
    const wrong = 'That code is not right. Try again, or use a backup code.';
    deleteAccount
      .mockRejectedValueOnce(codeNeeded())
      .mockRejectedValueOnce(new ApiError(400, wrong, 'invalid_two_factor_code'));
    open();
    fireEvent.change(passwordField(), { target: { value: PASSWORD } });
    confirm();
    await screen.findByText(CODE_NEEDED);
    fireEvent.change(codeField(), { target: { value: '000000' } });
    confirm();
    expect(await screen.findByText(wrong)).toBeTruthy();
    expect(deleteAccount).toHaveBeenLastCalledWith(PASSWORD, '000000');
    expect((passwordField() as HTMLInputElement).value).toBe(PASSWORD);
    expect(codeField().value).toBe('');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('once asked, wants a code before it sends again', async () => {
    deleteAccount.mockRejectedValueOnce(codeNeeded());
    open();
    fireEvent.change(passwordField(), { target: { value: PASSWORD } });
    confirm();
    await screen.findByText(CODE_NEEDED);
    expect(deleteAccount).toHaveBeenCalledTimes(1);
    confirm();
    await screen.findByText(CODE_NEEDED);
    expect(deleteAccount).toHaveBeenCalledTimes(1);
  });

  it('asks again from the start after Cancel', async () => {
    deleteAccount.mockRejectedValueOnce(codeNeeded()).mockResolvedValueOnce(undefined);
    open();
    fireEvent.change(passwordField(), { target: { value: PASSWORD } });
    confirm();
    await screen.findByText(CODE_NEEDED);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete account…' }));
    expect(screen.queryByLabelText('Two-factor code')).toBeNull();
    fireEvent.change(passwordField(), { target: { value: PASSWORD } });
    confirm();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/sign-in' }));
    expect(deleteAccount).toHaveBeenLastCalledWith(PASSWORD, undefined);
  });

  it('clears the password after a wrong password', async () => {
    deleteAccount.mockRejectedValue(
      new ApiError(400, 'That password is not right.', 'invalid_password'),
    );
    open();
    fireEvent.change(passwordField(), { target: { value: 'wrong' } });
    confirm();
    await screen.findByText('That password is not right.');
    expect((passwordField() as HTMLInputElement).value).toBe('');
  });

  it('explains a workspace that other people still use', async () => {
    const message =
      'You are the only owner of a workspace other people use. Make another member an owner before you delete your account.';
    deleteAccount.mockRejectedValue(new ApiError(409, message, 'sole_owner_with_members'));
    open();
    fireEvent.change(passwordField(), { target: { value: 'correct-horse-battery-staple' } });
    confirm();
    expect(await screen.findByText(message)).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
  });
});
