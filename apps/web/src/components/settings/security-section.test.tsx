// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { copy } from '../../lib/auth-errors';
import type { SecuritySection as Section } from './security-section';

const enable = vi.fn();
const sendVerificationEmail = vi.fn();
const EMAIL = 'ana@example.test';

vi.mock('../../lib/auth', () => ({
  authClient: {
    useSession: () => ({
      data: { user: { email: EMAIL, twoFactorEnabled: false } },
      isPending: false,
      error: null,
      refetch: vi.fn(),
      isRefetching: false,
    }),
    twoFactor: { enable: (body: unknown) => enable(body) },
    sendVerificationEmail: (body: unknown) => sendVerificationEmail(body),
  },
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
  TotpSetup: () => createElement('p', null, 'Scan the code'),
}));

let SecuritySection: typeof Section;

// The first import (the UI kit) is slow under jsdom: pay it once, up front.
beforeAll(async () => {
  ({ SecuritySection } = await import('./security-section'));
}, 60_000);

beforeEach(() => {
  enable.mockReset();
  sendVerificationEmail.mockReset().mockResolvedValue({ data: { status: true }, error: null });
});

afterEach(() => cleanup());

function setUp() {
  render(createElement(SecuritySection));
  fireEvent.change(screen.getByLabelText('Confirm your password'), {
    target: { value: 'correct-horse-battery-staple' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Set up two-factor' }));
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
    expect(enable).toHaveBeenCalledWith({ password: 'correct-horse-battery-staple' });
    expect(sendVerificationEmail).not.toHaveBeenCalled();
    expect(screen.queryByText(copy.confirmEmailSent)).toBeNull();
  });
});
