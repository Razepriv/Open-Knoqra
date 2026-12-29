// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api';
import { copy } from '../../lib/auth-errors';
import { REPLACE_LIMIT_MS } from '../../lib/session-replace';
import type { SecuritySection as Section } from './security-section';

const enable = vi.fn();
const verifyTotp = vi.fn();
const disable = vi.fn();
const generateBackupCodes = vi.fn();
const stepUp = vi.fn();
const sendVerificationEmail = vi.fn();
const EMAIL = 'ana@example.test';
const PASSWORD = 'correct-horse-battery-staple';
let twoFactorEnabled = false;

vi.mock('../../lib/auth', () => ({
  authClient: {
    useSession: () => ({
      data: { user: { email: EMAIL, twoFactorEnabled } },
      isPending: false,
      error: null,
      refetch: vi.fn(),
      isRefetching: false,
    }),
    twoFactor: {
      enable: (body: unknown) => enable(body),
      verifyTotp: (body: unknown) => verifyTotp(body),
      disable: (body: unknown) => disable(body),
      generateBackupCodes: (body: unknown) => generateBackupCodes(body),
    },
    sendVerificationEmail: (body: unknown) => sendVerificationEmail(body),
  },
}));
vi.mock('../../lib/two-factor-step-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/two-factor-step-up')>()),
  stepUpTwoFactor: (...args: unknown[]) => stepUp(...args),
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
// The reveal animation and the QR code measure and draw, which jsdom cannot do.
vi.mock('@knoqra/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./totp-setup', () => ({
  TotpSetup: ({
    onVerify,
    pending,
    error,
  }: {
    onVerify: (code: string) => void;
    pending: boolean;
    error: string | null;
  }) =>
    createElement(
      'div',
      null,
      createElement('p', null, 'Scan the code'),
      createElement(
        'button',
        { type: 'button', 'aria-busy': pending, onClick: () => onVerify('123456') },
        'Verify',
      ),
      error ? createElement('p', { role: 'alert' }, error) : null,
    ),
}));

let SecuritySection: typeof Section;

// The first import (the UI kit) is slow under jsdom: pay it once, up front.
beforeAll(async () => {
  ({ SecuritySection } = await import('./security-section'));
}, 60_000);

beforeEach(() => {
  twoFactorEnabled = false;
  enable.mockReset();
  verifyTotp.mockReset();
  disable.mockReset();
  generateBackupCodes.mockReset();
  stepUp.mockReset();
  sendVerificationEmail.mockReset().mockResolvedValue({ data: { status: true }, error: null });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Opens Security, confirms the password, and presses `button`. */
function submitPassword(button: string) {
  render(createElement(SecuritySection));
  fireEvent.change(screen.getByLabelText('Confirm your password'), {
    target: { value: PASSWORD },
  });
  fireEvent.click(screen.getByRole('button', { name: button }));
}

function setUp() {
  submitPassword('Set up two-factor');
}

/** Lets `REPLACE_LIMIT_MS` pass on the faked clock. */
async function pastTheLimit() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(REPLACE_LIMIT_MS);
  });
}

describe('Two-factor setup in Settings', () => {
  it('mails a fresh confirmation link when the email address is not confirmed yet', async () => {
    enable.mockResolvedValue({
      data: null,
      error: { code: 'EMAIL_NOT_VERIFIED', status: 403, message: 'Confirm your email address' },
    });
    setUp();
    expect(await screen.findByText(copy.confirmEmailSent)).toBeTruthy();
    expect(sendVerificationEmail).toHaveBeenCalledWith({ email: EMAIL });
  });

  it('points to the earlier link when a fresh one cannot be sent', async () => {
    enable.mockResolvedValue({ data: null, error: { code: 'EMAIL_NOT_VERIFIED', status: 403 } });
    sendVerificationEmail.mockResolvedValue({ data: null, error: { status: 429 } });
    setUp();
    expect(await screen.findByText(copy.confirmEmailFirst)).toBeTruthy();
  });

  it('shows the setup step for a confirmed address', async () => {
    enable.mockResolvedValue({
      data: { totpURI: 'otpauth://totp/KNOQRA:ana?secret=ABC', backupCodes: ['a', 'b'] },
      error: null,
    });
    setUp();
    expect(await screen.findByText('Scan the code')).toBeTruthy();
    expect(enable).toHaveBeenCalledWith({ password: PASSWORD });
    expect(sendVerificationEmail).not.toHaveBeenCalled();
    expect(screen.queryByText(copy.confirmEmailSent)).toBeNull();
  });
});

describe('A setup code answered with "two-factor is already on"', () => {
  const alreadyOn = {
    data: null,
    error: {
      code: 'TWO_FACTOR_ALREADY_ON',
      status: 403,
      message: 'Two-factor sign-in is already on for this account',
    },
  };

  function setupWithCodes(codes: string[]) {
    enable.mockResolvedValue({
      data: { totpURI: 'otpauth://totp/KNOQRA:ana?secret=ABC', backupCodes: codes },
      error: null,
    });
  }

  it('points to new backup codes, showing none, when an earlier code of this setup got no answer', async () => {
    setupWithCodes(['aaaa-1111', 'bbbb-2222']);
    // The first code's answer is lost, though it turned two-factor on; the code sent again hears so.
    verifyTotp.mockRejectedValueOnce(new TypeError('Network request failed'));
    verifyTotp.mockResolvedValueOnce(alreadyOn);
    setUp();
    expect(await screen.findByText('Scan the code')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    // The codes may have been replaced in another tab meanwhile, so none are shown.
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(copy.twoFactorOnSaveNewCodes),
    );
    expect(screen.queryByText('aaaa-1111')).toBeNull();
    expect(screen.queryByText('bbbb-2222')).toBeNull();
    expect(verifyTotp).toHaveBeenCalledTimes(2);
  });

  it('points to new backup codes when the first code was still running at the limit', async () => {
    setupWithCodes(['aaaa-1111']);
    // The first request runs on past the limit and turns two-factor on; the code sent again hears so.
    verifyTotp.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValueOnce(alreadyOn);
    setUp();
    expect(await screen.findByText('Scan the code')).toBeTruthy();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await pastTheLimit();
    expect(screen.getByRole('alert').textContent).toBe(copy.twoFactorOnUnconfirmed);
    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(copy.twoFactorOnSaveNewCodes),
    );
    expect(screen.queryByText('aaaa-1111')).toBeNull();
    expect(verifyTotp).toHaveBeenCalledTimes(2);
  });

  it('shows no codes when two-factor came on somewhere else', async () => {
    setupWithCodes(['aaaa-1111']);
    verifyTotp.mockResolvedValue(alreadyOn);
    setUp();
    expect(await screen.findByText('Scan the code')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect((await screen.findByRole('alert')).textContent).toBe(copy.twoFactorOnElsewhere);
    expect(screen.queryByText('aaaa-1111')).toBeNull();
  });

  it('still shows a wrong code as wrong, and a later "already on" as elsewhere', async () => {
    setupWithCodes(['aaaa-1111']);
    verifyTotp
      .mockResolvedValueOnce({ data: null, error: { code: 'INVALID_CODE', status: 401 } })
      .mockResolvedValueOnce(alreadyOn);
    setUp();
    expect(await screen.findByText('Scan the code')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect((await screen.findByRole('alert')).textContent).toBe(copy.twoFactorInvalid);
    // A refused code did not turn two-factor on, so "already on" came from somewhere else.
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(copy.twoFactorOnElsewhere),
    );
    expect(screen.queryByText('aaaa-1111')).toBeNull();
  });
});

describe('A two-factor change with no answer from the server', () => {
  it('stops waiting for the first code at the limit, and says two-factor may already be on', async () => {
    enable.mockResolvedValue({
      data: { totpURI: 'otpauth://totp/KNOQRA:ana?secret=ABC', backupCodes: ['a', 'b'] },
      error: null,
    });
    verifyTotp.mockReturnValue(new Promise(() => undefined));
    setUp();
    expect(await screen.findByText('Scan the code')).toBeTruthy();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(screen.getByRole('button', { name: 'Verify' }).getAttribute('aria-busy')).toBe('true');

    await pastTheLimit();
    expect(screen.getByRole('alert').textContent).toBe(copy.twoFactorOnUnconfirmed);
    expect(screen.getByRole('button', { name: 'Verify' }).getAttribute('aria-busy')).toBe('false');
    // Nothing cuts the request off, so the new session's cookie can still land.
    expect(verifyTotp).toHaveBeenCalledWith({ code: '123456' });
  });

  it('stops waiting to turn two-factor off at the limit, and says it may already be off', async () => {
    twoFactorEnabled = true;
    disable.mockReturnValue(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    submitPassword('Turn off two-factor');
    const turnOff = screen.getByRole('button', { name: 'Turn off two-factor' });
    expect(turnOff.getAttribute('aria-busy')).toBe('true');

    await pastTheLimit();
    expect(screen.getByText(copy.twoFactorOffUnconfirmed)).toBeTruthy();
    expect(turnOff.getAttribute('aria-busy')).toBe('false');
    expect(disable).toHaveBeenCalledWith({ password: PASSWORD });
  });
});

describe('Turning two-factor off or new backup codes when the server asks for a code', () => {
  const TOKEN = 'step-up-token';
  const codeRequired = {
    data: null,
    error: {
      code: 'TWO_FACTOR_CODE_REQUIRED',
      status: 403,
      message: 'Enter a code from your authenticator app, or a backup code, to make this change',
    },
  };
  const withToken = { fetchOptions: { headers: { 'x-knoqra-step-up': TOKEN } } };

  /** Presses `button` with the password, and waits for the code field the server asked for. */
  async function askedForCode(button: string) {
    submitPassword(button);
    return (await screen.findByLabelText('Two-factor code')) as HTMLInputElement;
  }

  function typeCode(field: HTMLInputElement, code: string) {
    fireEvent.change(field, { target: { value: code } });
  }

  it('sends exactly what it did before when the server asks for no code', async () => {
    twoFactorEnabled = true;
    generateBackupCodes.mockResolvedValue({ data: { backupCodes: ['aaaa-1111'] }, error: null });
    submitPassword('New backup codes');
    expect(await screen.findByText('aaaa-1111')).toBeTruthy();
    expect(generateBackupCodes).toHaveBeenCalledWith({ password: PASSWORD });
    expect(stepUp).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Two-factor code')).toBeNull();
  });

  it('shows the code field, keeps the password, then turns two-factor off with the token', async () => {
    twoFactorEnabled = true;
    disable.mockResolvedValueOnce(codeRequired).mockResolvedValueOnce({
      data: { status: true },
      error: null,
    });
    stepUp.mockResolvedValue(TOKEN);
    const field = await askedForCode('Turn off two-factor');
    expect(screen.getByText(copy.twoFactorCodeNeeded)).toBeTruthy();
    expect(screen.getByText(copy.twoFactorLostHelp)).toBeTruthy();
    expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe(
      PASSWORD,
    );

    typeCode(field, ' 123456 ');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off two-factor' }));
    await waitFor(() => expect(disable).toHaveBeenCalledTimes(2));
    expect(stepUp).toHaveBeenCalledWith('disable', PASSWORD, '123456');
    expect(disable).toHaveBeenLastCalledWith({ password: PASSWORD, ...withToken });
    // Neither the password nor the code stays in the form.
    expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe('');
  });

  it('makes new backup codes with a backup code and the token', async () => {
    twoFactorEnabled = true;
    generateBackupCodes
      .mockResolvedValueOnce(codeRequired)
      .mockResolvedValueOnce({ data: { backupCodes: ['cccc-3333'] }, error: null });
    stepUp.mockResolvedValue(TOKEN);
    const field = await askedForCode('New backup codes');
    typeCode(field, 'abcd-efgh');
    fireEvent.click(screen.getByRole('button', { name: 'New backup codes' }));
    expect(await screen.findByText('cccc-3333')).toBeTruthy();
    expect(stepUp).toHaveBeenCalledWith('generate-backup-codes', PASSWORD, 'abcd-efgh');
    expect(generateBackupCodes).toHaveBeenLastCalledWith({ password: PASSWORD, ...withToken });
  });

  it('asks for the code before sending anything when the field is empty', async () => {
    twoFactorEnabled = true;
    disable.mockResolvedValue(codeRequired);
    await askedForCode('Turn off two-factor');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off two-factor' }));
    expect(await screen.findByText(copy.twoFactorCodeNeeded)).toBeTruthy();
    expect(stepUp).not.toHaveBeenCalled();
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it('shows a wrong code on the code field, keeps the password, and changes nothing', async () => {
    twoFactorEnabled = true;
    disable.mockResolvedValue(codeRequired);
    stepUp.mockRejectedValue(
      new ApiError(400, 'That code is not right. Try again.', 'invalid_two_factor_code'),
    );
    const field = await askedForCode('Turn off two-factor');
    typeCode(field, '000000');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off two-factor' }));
    expect(await screen.findByText('That code is not right. Try again.')).toBeTruthy();
    expect(disable).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe(
      PASSWORD,
    );
    expect(field.value).toBe('');
  });

  it('shows a wrong password on the password field', async () => {
    twoFactorEnabled = true;
    disable.mockResolvedValue(codeRequired);
    stepUp.mockRejectedValue(new ApiError(400, 'Password not right', 'invalid_password'));
    const field = await askedForCode('Turn off two-factor');
    typeCode(field, '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off two-factor' }));
    expect(await screen.findByText(copy.passwordIncorrect)).toBeTruthy();
    expect((screen.getByLabelText('Confirm your password') as HTMLInputElement).value).toBe('');
    expect(disable).toHaveBeenCalledTimes(1);
  });

  it('shows the server wording for the wait after too many wrong codes', async () => {
    twoFactorEnabled = true;
    disable.mockResolvedValue(codeRequired);
    const wait = 'Too many wrong codes. Wait 15 minutes, then try again.';
    stepUp.mockRejectedValue(new ApiError(429, wait, 'rate_limited'));
    const field = await askedForCode('Turn off two-factor');
    typeCode(field, '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off two-factor' }));
    expect(await screen.findByText(wait)).toBeTruthy();
  });

  it('says to sign in again when the session never passed two-factor', async () => {
    twoFactorEnabled = true;
    disable.mockResolvedValue(codeRequired);
    stepUp.mockRejectedValue(new ApiError(403, 'Sign in again', 'reauth_required'));
    const field = await askedForCode('Turn off two-factor');
    typeCode(field, '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Turn off two-factor' }));
    expect(await screen.findByText(copy.twoFactorSignInFirst)).toBeTruthy();
  });

  it('asks for new backup codes with no code after the last backup code was used', async () => {
    twoFactorEnabled = true;
    generateBackupCodes
      .mockResolvedValueOnce(codeRequired)
      .mockResolvedValueOnce({ data: { backupCodes: ['dddd-4444'] }, error: null });
    stepUp.mockResolvedValue(TOKEN);
    await askedForCode('New backup codes');
    fireEvent.click(screen.getByRole('button', { name: 'No backup codes left?' }));
    expect(await screen.findByText('dddd-4444')).toBeTruthy();
    expect(stepUp).toHaveBeenCalledWith('generate-backup-codes', PASSWORD, undefined);
    expect(generateBackupCodes).toHaveBeenLastCalledWith({ password: PASSWORD, ...withToken });
  });

  it('explains when new codes without a code are not allowed', async () => {
    twoFactorEnabled = true;
    generateBackupCodes.mockResolvedValue(codeRequired);
    stepUp.mockRejectedValue(
      new ApiError(400, 'Enter a code from your authenticator app.', 'invalid_two_factor_code'),
    );
    await askedForCode('New backup codes');
    fireEvent.click(screen.getByRole('button', { name: 'No backup codes left?' }));
    expect(await screen.findByText(copy.twoFactorNoCodesLeft)).toBeTruthy();
    expect(generateBackupCodes).toHaveBeenCalledTimes(1);
  });
});
