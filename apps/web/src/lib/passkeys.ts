import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { ApiError } from './api';
import { authClient } from './auth';
import {
  type AuthErrorLike,
  PASSKEY_ALREADY_ADDED,
  PASSKEY_CANCELLED,
  PASSKEY_DEVICE_FAILED,
} from './auth-errors';
import { STEP_UP_HEADER } from './two-factor-step-up';
import { describeDevice } from './user-agent';

/*
 * Passkeys: sign in with Face ID, a fingerprint or the device PIN instead of a password. The
 * server side is Better Auth's passkey plugin plus the API's own rules (apps/api/src/auth/
 * passkeys.ts). The browser code that talks to the device loads only when a passkey is used, so
 * it stays out of the first download.
 */

export const passkeysKey = ['passkeys'] as const;

/** A passkey as Settings lists it. */
export interface Passkey {
  id: string;
  name?: string | null;
  createdAt?: string | Date | null;
  /** True when the passkey syncs to the person's other devices (iCloud Keychain, Google). */
  backedUp?: boolean;
}

/** True when this browser can make and use passkeys. */
export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function';
}

const loadWebAuthn = () => import('@simplewebauthn/browser');

/** What the browser's passkey prompt threw, as an error code. Closing it is not a failure. */
export function deviceError(error: unknown): AuthErrorLike {
  const name = error instanceof Error ? error.name : '';
  // Closed, timed out, or refused because the page lost focus: the person can simply retry.
  if (name === 'NotAllowedError' || name === 'AbortError') return { code: PASSKEY_CANCELLED };
  // This device already holds a passkey for this account.
  if (name === 'InvalidStateError') return { code: PASSKEY_ALREADY_ADDED };
  return { code: PASSKEY_DEVICE_FAILED };
}

async function call<T>(
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ data: T | null; error: AuthErrorLike | null }> {
  try {
    const result = await authClient.$fetch<T>(
      path,
      body === undefined
        ? { method: 'GET' }
        : headers
          ? { method: 'POST', body, headers }
          : { method: 'POST', body },
    );
    return {
      data: (result.data as T | null) ?? null,
      error: (result.error as AuthErrorLike) ?? null,
    };
  } catch {
    return { data: null, error: { status: 0 } };
  }
}

/** The passkeys of the signed-in account. Throws for the query's error state. */
export async function listPasskeys(): Promise<Passkey[]> {
  const { data, error } = await call<Passkey[]>('/passkey/list-user-passkeys');
  if (error || !data) throw new ApiError(error?.status ?? 0, 'Could not load your passkeys.');
  return data;
}

export async function removePasskey(id: string): Promise<void> {
  const { error } = await call('/passkey/delete-passkey', { id });
  if (error) throw new ApiError(error.status ?? 0, 'Could not remove that passkey.');
}

/** A passkey the server is ready to save once this device makes it. */
export interface PendingPasskey {
  options: PublicKeyCredentialCreationOptionsJSON;
}

/**
 * Step one of adding a passkey: the password typed again, with the step-up token when the server
 * asked for a two-factor code (`TWO_FACTOR_CODE_REQUIRED`; sent as STEP_UP_HEADER). Then fetches
 * what the device needs and loads the browser code, so step two can ask the device straight from
 * the person's click (some browsers only show the prompt for a click, not after a wait).
 */
export async function preparePasskey(
  password: string,
  stepUpToken?: string,
): Promise<{ pending: PendingPasskey | null; error: AuthErrorLike | null }> {
  const confirmed = await call(
    '/passkey/confirm-password',
    { password },
    stepUpToken ? { [STEP_UP_HEADER]: stepUpToken } : undefined,
  );
  if (confirmed.error) return { pending: null, error: confirmed.error };
  const [options] = await Promise.all([
    call<PublicKeyCredentialCreationOptionsJSON>('/passkey/generate-register-options'),
    loadWebAuthn().catch(() => null),
  ]);
  if (options.error || !options.data)
    return { pending: null, error: options.error ?? { status: 0 } };
  return { pending: { options: options.data }, error: null };
}

/** The name a new passkey gets: where it was added, such as "Safari on macOS". */
export function passkeyName(userAgent: string = navigator.userAgent): string {
  const device = describeDevice(userAgent);
  return device.browser || device.os ? device.label : 'Passkey';
}

/** Step two: the device makes the passkey (Face ID, a fingerprint or the PIN), the server saves it. */
export async function createPasskey(
  pending: PendingPasskey,
): Promise<{ error: AuthErrorLike | null }> {
  let response: unknown;
  try {
    const { startRegistration } = await loadWebAuthn();
    response = await startRegistration({ optionsJSON: pending.options });
  } catch (error) {
    return { error: deviceError(error) };
  }
  const saved = await call('/passkey/verify-registration', { response, name: passkeyName() });
  return { error: saved.error };
}

/**
 * Signs in with a passkey this browser or a nearby phone offers, with no email or password. On
 * success the session cookie is set and the session store is told to read it again.
 */
export async function signInWithPasskey(): Promise<{ error: AuthErrorLike | null }> {
  const [options, webauthn] = await Promise.all([
    call<PublicKeyCredentialRequestOptionsJSON>('/passkey/generate-authenticate-options'),
    loadWebAuthn().catch(() => null),
  ]);
  if (options.error || !options.data) return { error: options.error ?? { status: 0 } };
  if (!webauthn) return { error: { status: 0 } };
  let response: unknown;
  try {
    response = await webauthn.startAuthentication({ optionsJSON: options.data });
  } catch (error) {
    return { error: deviceError(error) };
  }
  const verified = await call('/passkey/verify-authentication', { response });
  if (!verified.error) authClient.$store.notify('$sessionSignal');
  return { error: verified.error };
}
