import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backupCodesFile,
  clearTwoFactorPending,
  groupSecret,
  markTwoFactorPending,
  needsTwoFactor,
  normalizeCode,
  secretFromUri,
  TWO_FACTOR_PENDING_KEY,
  TWO_FACTOR_PENDING_MS,
  twoFactorEnded,
  twoFactorLanding,
  twoFactorPending,
} from './two-factor';

describe('secretFromUri', () => {
  it('reads the shared secret from an otpauth URI', () => {
    expect(
      secretFromUri(
        'otpauth://totp/KNOQRA:ana%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=KNOQRA',
      ),
    ).toBe('JBSWY3DPEHPK3PXP');
  });

  it('returns null for anything that is not a usable URI', () => {
    expect(secretFromUri('not a uri')).toBeNull();
    expect(secretFromUri('otpauth://totp/KNOQRA:ana?issuer=KNOQRA')).toBeNull();
  });
});

describe('groupSecret', () => {
  it('splits the secret into readable groups of four', () => {
    expect(groupSecret('JBSWY3DPEHPK3PXP')).toBe('JBSW Y3DP EHPK 3PXP');
  });
});

describe('normalizeCode', () => {
  it('strips spaces from a typed or pasted code and keeps dashes', () => {
    expect(normalizeCode(' 123 456 ')).toBe('123456');
    expect(normalizeCode('abcde-12345')).toBe('abcde-12345');
  });
});

describe('backupCodesFile', () => {
  it('writes a plain-text file with one code per line and a warning', () => {
    const text = backupCodesFile(['aaaaa-11111', 'bbbbb-22222']);
    expect(text).toContain('KNOQRA backup codes');
    expect(text).toContain('aaaaa-11111\nbbbbb-22222');
    expect(text).toMatch(/once/i);
  });
});

describe('needsTwoFactor', () => {
  it('is true only for a sign-in answer that asks for a second factor', () => {
    expect(needsTwoFactor({ twoFactorRedirect: true, twoFactorMethods: ['totp'] })).toBe(true);
    expect(needsTwoFactor({ twoFactorRedirect: false })).toBe(false);
    expect(needsTwoFactor({ user: { id: 'x' }, token: 't' })).toBe(false);
    expect(needsTwoFactor(null)).toBe(false);
    expect(needsTwoFactor(undefined)).toBe(false);
  });
});

describe('a sign-in waiting for its code', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  const NOW = 1_800_000_000_000;

  beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', storage);
    clearTwoFactorPending();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is not waiting until a sign-in says so', () => {
    expect(twoFactorPending(NOW)).toBe(false);
    // Checking that storage keeps notes leaves nothing behind.
    expect(store.size).toBe(0);
  });

  it('waits from the sign-in for 10 minutes, as long as the pending sign-in lasts', () => {
    markTwoFactorPending(NOW);
    expect(twoFactorPending(NOW)).toBe(true);
    expect(twoFactorPending(NOW + TWO_FACTOR_PENDING_MS - 1)).toBe(true);
    expect(twoFactorPending(NOW + TWO_FACTOR_PENDING_MS)).toBe(false);
  });

  it('keeps a time only, in this browser, so a reload of the step still shows it', () => {
    markTwoFactorPending(NOW);
    expect([...store.entries()]).toEqual([
      [TWO_FACTOR_PENDING_KEY, String(NOW + TWO_FACTOR_PENDING_MS)],
    ]);
    // A reload forgets the note in memory; the stored one still says the sign-in waits.
    const reloaded = String(NOW + TWO_FACTOR_PENDING_MS);
    clearTwoFactorPending();
    store.set(TWO_FACTOR_PENDING_KEY, reloaded);
    expect(twoFactorPending(NOW)).toBe(true);
  });

  it('stops waiting once the sign-in finishes', () => {
    markTwoFactorPending(NOW);
    clearTwoFactorPending();
    expect(twoFactorPending(NOW)).toBe(false);
    expect(store.size).toBe(0);
  });

  it('ignores a stored value that is not a time', () => {
    store.set(TWO_FACTOR_PENDING_KEY, 'soon');
    expect(twoFactorPending(NOW)).toBe(false);
  });

  it('still opens the step after a sign-in when storage refuses to save', () => {
    vi.stubGlobal('localStorage', {
      ...storage,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    markTwoFactorPending(NOW);
    expect(twoFactorPending(NOW)).toBe(true);
  });

  it('still opens the step after a reload when storage reads but refuses to save', () => {
    vi.stubGlobal('localStorage', {
      ...storage,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    markTwoFactorPending(NOW);
    // A reload forgets the note in memory, and storage never kept one.
    clearTwoFactorPending();
    expect(twoFactorPending(NOW)).toBe(true);
  });

  it('shows the step when storage cannot be read, rather than send a sign-in away', () => {
    vi.stubGlobal('localStorage', {
      ...storage,
      getItem: () => {
        throw new Error('SecurityError');
      },
    });
    expect(twoFactorPending(NOW)).toBe(true);
  });
});

describe('twoFactorEnded', () => {
  it('is true for the answers that drop the sign-in waiting for its code', () => {
    expect(twoFactorEnded({ code: 'INVALID_TWO_FACTOR_COOKIE' })).toBe(true);
    expect(twoFactorEnded({ code: 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE' })).toBe(true);
  });

  it('is false for a wrong code or a failure that leaves the sign-in waiting', () => {
    expect(twoFactorEnded({ code: 'INVALID_CODE' })).toBe(false);
    expect(twoFactorEnded({})).toBe(false);
    expect(twoFactorEnded(null)).toBe(false);
  });
});

describe('twoFactorLanding', () => {
  it('sends a signed-out visit with nothing waiting to sign in, keeping next', () => {
    expect(twoFactorLanding('unauthenticated', false, undefined)).toEqual({ kind: 'sign-in' });
    expect(twoFactorLanding('unauthenticated', false, '/inbox')).toEqual({
      kind: 'sign-in',
      next: '/inbox',
    });
  });

  it('shows the code step while a sign-in waits for it', () => {
    expect(twoFactorLanding('unauthenticated', true, '/inbox')).toBeNull();
    // The session check could not reach the server: the step stays, as before.
    expect(twoFactorLanding('unreachable', true, undefined)).toBeNull();
  });

  it('sends a signed-in visit on to next, or to the Desk', () => {
    expect(twoFactorLanding('authenticated', false, undefined)).toEqual({ kind: 'desk' });
    expect(twoFactorLanding('authenticated', true, undefined)).toEqual({ kind: 'desk' });
    expect(twoFactorLanding('authenticated', true, '/numbers')).toEqual({
      kind: 'next',
      href: '/numbers',
    });
  });

  it('sends a visit that cannot be checked, with nothing waiting, to sign in', () => {
    expect(twoFactorLanding('unreachable', false, undefined)).toEqual({ kind: 'sign-in' });
  });
});
