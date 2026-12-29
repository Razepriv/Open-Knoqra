import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  copy,
  PASSKEY_ALREADY_ADDED,
  PASSKEY_CANCELLED,
  PASSKEY_DEVICE_FAILED,
  passkeyAddErrorMessage,
  passkeySignInErrorMessage,
} from './auth-errors';

const $fetch = vi.fn();
const notify = vi.fn();
const startRegistration = vi.fn();
const startAuthentication = vi.fn();

vi.mock('./auth', () => ({
  authClient: {
    $fetch: (path: string, init: unknown) => $fetch(path, init),
    $store: { notify: (signal: string) => notify(signal) },
  },
}));
vi.mock('@simplewebauthn/browser', () => ({
  startRegistration: (args: unknown) => startRegistration(args),
  startAuthentication: (args: unknown) => startAuthentication(args),
}));

const {
  createPasskey,
  deviceError,
  listPasskeys,
  passkeyName,
  preparePasskey,
  removePasskey,
  signInWithPasskey,
} = await import('./passkeys');

const ok = (data: unknown) => ({ data, error: null });
const failed = (error: Record<string, unknown>) => ({ data: null, error });

function domError(name: string): Error {
  const error = new Error('the device said no');
  error.name = name;
  return error;
}

beforeEach(() => {
  $fetch.mockReset();
  notify.mockReset();
  startRegistration.mockReset();
  startAuthentication.mockReset();
  vi.stubGlobal('navigator', {
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15',
  });
});

describe('adding a passkey', () => {
  it('checks the password first, then fetches what the device needs', async () => {
    const options = { challenge: 'abc', rp: { id: 'example.com' } };
    $fetch.mockResolvedValueOnce(ok({ status: true })).mockResolvedValueOnce(ok(options));
    const { pending, error } = await preparePasskey('correct-horse-battery-staple');
    expect(error).toBeNull();
    expect(pending).toEqual({ options });
    expect($fetch.mock.calls.map(([path]) => path)).toEqual([
      '/passkey/confirm-password',
      '/passkey/generate-register-options',
    ]);
    expect($fetch.mock.calls[0]?.[1]).toEqual({
      method: 'POST',
      body: { password: 'correct-horse-battery-staple' },
    });
  });

  it('sends the step-up token with the password when the server asked for a code', async () => {
    $fetch
      .mockResolvedValueOnce(ok({ status: true }))
      .mockResolvedValueOnce(ok({ challenge: 'c' }));
    const { error } = await preparePasskey('correct-horse-battery-staple', 'door-token');
    expect(error).toBeNull();
    expect($fetch.mock.calls[0]?.[1]).toEqual({
      method: 'POST',
      body: { password: 'correct-horse-battery-staple' },
      headers: { 'x-knoqra-step-up': 'door-token' },
    });
    // Only the password step carries it: the registration steps need the door it opens.
    expect($fetch.mock.calls[1]?.[1]).toEqual({ method: 'GET' });
  });

  it('passes on the code request without asking for options', async () => {
    $fetch.mockResolvedValueOnce(failed({ code: 'TWO_FACTOR_CODE_REQUIRED', status: 403 }));
    const { pending, error } = await preparePasskey('correct-horse-battery-staple');
    expect(pending).toBeNull();
    expect(error?.code).toBe('TWO_FACTOR_CODE_REQUIRED');
    expect(passkeyAddErrorMessage(error ?? {})).toBe(copy.twoFactorCodeNeeded);
    expect($fetch).toHaveBeenCalledOnce();
  });

  it('stops at a wrong password without asking for options', async () => {
    $fetch.mockResolvedValueOnce(failed({ code: 'INVALID_PASSWORD', status: 400 }));
    const { pending, error } = await preparePasskey('wrong');
    expect(pending).toBeNull();
    expect(error?.code).toBe('INVALID_PASSWORD');
    expect($fetch).toHaveBeenCalledOnce();
  });

  it('saves what the device made, named after where it was added', async () => {
    const answer = { id: 'cred', response: {} };
    startRegistration.mockResolvedValue(answer);
    $fetch.mockResolvedValueOnce(ok({ id: 'pk1' }));
    const { error } = await createPasskey({ options: { challenge: 'abc' } as never });
    expect(error).toBeNull();
    expect(startRegistration).toHaveBeenCalledWith({ optionsJSON: { challenge: 'abc' } });
    expect($fetch).toHaveBeenCalledWith('/passkey/verify-registration', {
      method: 'POST',
      body: { response: answer, name: 'Safari on macOS' },
    });
  });

  it('saves nothing when the person closes the prompt', async () => {
    startRegistration.mockRejectedValue(domError('NotAllowedError'));
    const { error } = await createPasskey({ options: { challenge: 'abc' } as never });
    expect(error?.code).toBe(PASSKEY_CANCELLED);
    expect($fetch).not.toHaveBeenCalled();
  });
});

describe('signing in with a passkey', () => {
  it('asks the device and tells the session store once the server agrees', async () => {
    const answer = { id: 'cred', response: {} };
    $fetch.mockResolvedValueOnce(ok({ challenge: 'xyz' })).mockResolvedValueOnce(ok({}));
    startAuthentication.mockResolvedValue(answer);
    const { error } = await signInWithPasskey();
    expect(error).toBeNull();
    expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: 'xyz' } });
    expect($fetch).toHaveBeenLastCalledWith('/passkey/verify-authentication', {
      method: 'POST',
      body: { response: answer },
    });
    expect(notify).toHaveBeenCalledWith('$sessionSignal');
  });

  it('passes on a passkey the server does not know', async () => {
    $fetch
      .mockResolvedValueOnce(ok({ challenge: 'xyz' }))
      .mockResolvedValueOnce(failed({ code: 'PASSKEY_NOT_FOUND', status: 401 }));
    startAuthentication.mockResolvedValue({ id: 'cred' });
    const { error } = await signInWithPasskey();
    expect(error?.code).toBe('PASSKEY_NOT_FOUND');
    expect(notify).not.toHaveBeenCalled();
  });

  it('treats a network failure as unreachable', async () => {
    $fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    const { error } = await signInWithPasskey();
    expect(error).toEqual({ status: 0 });
    expect(startAuthentication).not.toHaveBeenCalled();
  });
});

describe('listing and removing', () => {
  it('lists, and throws for the error state', async () => {
    $fetch.mockResolvedValueOnce(ok([{ id: 'pk1', name: 'Safari on macOS' }]));
    expect(await listPasskeys()).toEqual([{ id: 'pk1', name: 'Safari on macOS' }]);
    $fetch.mockResolvedValueOnce(failed({ status: 401 }));
    await expect(listPasskeys()).rejects.toMatchObject({ status: 401 });
  });

  it('removes by id', async () => {
    $fetch.mockResolvedValueOnce(ok({ status: true }));
    await removePasskey('pk1');
    expect($fetch).toHaveBeenCalledWith('/passkey/delete-passkey', {
      method: 'POST',
      body: { id: 'pk1' },
    });
    $fetch.mockResolvedValueOnce(failed({ status: 401 }));
    await expect(removePasskey('pk1')).rejects.toMatchObject({ status: 401 });
  });
});

describe('device errors and names', () => {
  it('reads what the browser prompt threw', () => {
    expect(deviceError(domError('NotAllowedError')).code).toBe(PASSKEY_CANCELLED);
    expect(deviceError(domError('AbortError')).code).toBe(PASSKEY_CANCELLED);
    expect(deviceError(domError('InvalidStateError')).code).toBe(PASSKEY_ALREADY_ADDED);
    expect(deviceError(domError('SecurityError')).code).toBe(PASSKEY_DEVICE_FAILED);
    expect(deviceError('not an error').code).toBe(PASSKEY_DEVICE_FAILED);
  });

  it('names a passkey after the browser and system, or plainly', () => {
    expect(
      passkeyName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iOS');
    expect(passkeyName('')).toBe('Passkey');
  });
});

describe('passkey error copy', () => {
  it('says nothing when the person closed the sign-in prompt', () => {
    expect(passkeySignInErrorMessage({ code: PASSKEY_CANCELLED })).toBeNull();
    expect(passkeySignInErrorMessage({ code: 'PASSKEY_NOT_FOUND', status: 401 })).toBe(
      copy.passkeyNotFound,
    );
    expect(passkeySignInErrorMessage({ status: 429 })).toBe(copy.tooManyAttempts);
    expect(passkeySignInErrorMessage({ status: 0 })).toBe(copy.passkeySignInFailed);
  });

  it('explains each way adding can stop', () => {
    expect(passkeyAddErrorMessage({ code: 'INVALID_PASSWORD' })).toBe(copy.passwordIncorrect);
    expect(passkeyAddErrorMessage({ code: PASSKEY_CANCELLED })).toBe(copy.passkeyAddCancelled);
    expect(passkeyAddErrorMessage({ code: PASSKEY_ALREADY_ADDED })).toBe(copy.passkeyAlreadyAdded);
    expect(passkeyAddErrorMessage({ code: PASSKEY_DEVICE_FAILED })).toBe(copy.passkeyDeviceFailed);
    expect(passkeyAddErrorMessage({ code: 'PASSKEY_CONFIRMATION_REQUIRED' })).toBe(
      copy.passkeyPasswordFirst,
    );
    expect(passkeyAddErrorMessage({ code: 'PASSKEY_TWO_FACTOR_REQUIRED' })).toBe(
      copy.passkeyTwoFactorFirst,
    );
    expect(passkeyAddErrorMessage({ code: 'SESSION_NOT_FRESH' })).toBe(copy.passkeyNotFresh);
    expect(passkeyAddErrorMessage({ status: 429 })).toBe(copy.tooManyAttempts);
    expect(passkeyAddErrorMessage({ status: 500 })).toBe(copy.passkeyAddFailed);
  });

  it('uses no em dashes', () => {
    for (const text of Object.values(copy)) expect(text).not.toContain('—');
  });
});
