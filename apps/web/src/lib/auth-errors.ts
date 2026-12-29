/** The fields of a Better Auth client error this app reads. */
export interface AuthErrorLike {
  code?: string | undefined;
  status?: number | undefined;
  message?: string | undefined;
  /**
   * The API's own error envelope (`{ data, error: { code, message } }`), which Better Auth's client
   * spreads into its error object. Every 429 on `/api/auth` answers in it.
   */
  error?: { code?: string | undefined; message?: string | undefined } | null | undefined;
}

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;
/** The server's display-name rule (`PATCH /api/v1/me` and sign-up): 1 to 120 UTF-16 units. */
export const MAX_NAME_LENGTH = 120;

export const copy = {
  passwordRule: `At least ${MIN_PASSWORD_LENGTH} characters.`,
  passwordTooShort: `Use at least ${MIN_PASSWORD_LENGTH} characters.`,
  passwordTooLong: `Use ${MAX_PASSWORD_LENGTH} characters or fewer.`,
  passwordRequired: 'Enter your password.',
  nameRequired: 'Tell us what to call you.',
  nameTooLong: `Use ${MAX_NAME_LENGTH} characters or fewer.`,
  nameInvalidCharacters: 'Remove the hidden control characters from your name.',
  nameOneLine: 'Keep your name on one line.',
  nameRejected: `Use 1 to ${MAX_NAME_LENGTH} characters, without hidden control characters.`,
  emailInvalid: 'Enter an email address like name@company.com.',
  emailTaken: 'That email is already registered.',
  signUpFailed: 'We could not create your account. Try again in a moment.',
  termsRequired: 'Agree to the Terms of Service and Privacy Policy to create an account.',
  wrongCredentials: "That email and password don't match.",
  signInFailed: 'We could not sign you in. Try again in a moment.',
  signOutFailed: 'We could not sign you out. Try again.',
  sessionExpired: 'Your session ended. Sign in again to continue.',
  emailNotVerified: 'Verify your email first. Check your inbox for the link.',
  tooManyAttempts: 'Too many attempts. Wait a minute and try again.',
  unreachableTitle: "We can't reach KNOQRA right now",
  unreachableBody: 'Check your connection, then try again. Your work is safe.',
  retry: 'Try again',
  cancel: 'Cancel',
  passwordMismatch: "The two passwords don't match.",
  passwordIncorrect: 'That password is not right.',
  twoFactorInvalid: "That code didn't work. Check it and try again.",
  twoFactorExpired: 'That sign-in timed out. Go back and sign in again.',
  twoFactorFailed: 'We could not check that code. Try again in a moment.',
  twoFactorAlreadySignedIn: 'You are already signed in. Reload the page to go on.',
  twoFactorOnElsewhere: 'Two-factor sign-in is already on. Reload the page to see it.',
  twoFactorOnSaveNewCodes:
    'Two-factor sign-in is on. Reload the page, then choose New backup codes to save a fresh set.',
  securityFailed: 'We could not make that change. Try again in a moment.',
  twoFactorSignInFirst:
    'Sign out, then sign in again with your two-factor code. Then you can make this change.',
  twoFactorCodeNeeded: 'Enter a code from your authenticator app, or a backup code.',
  twoFactorCodeWrong: 'That code is not right. Try again, or use a backup code.',
  twoFactorCodeHint:
    'The 6-digit code your app shows now, or a backup code. A backup code is used up.',
  twoFactorLostHelp:
    'Lost your authenticator app and every backup code? Contact support to reset two-factor sign-in.',
  twoFactorNoCodesLeft:
    'This works only right after you sign in with your last backup code. Otherwise enter a code.',
  twoFactorOffElsewhere: 'Two-factor sign-in is already off. Reload the page to see it.',
  twoFactorOnUnconfirmed:
    "We haven't heard back yet, so two-factor may already be on. Reload the page to check. If it is on, choose New backup codes to save a fresh set.",
  twoFactorOffUnconfirmed:
    "We haven't heard back yet, so two-factor may already be off. Reload the page to check.",
  confirmEmailFirst:
    'Confirm your email address first: open the link we emailed you, then set up two-factor.',
  confirmEmailSent:
    'Confirm your email address first. We just emailed you a link: open it, then set up two-factor.',
  confirmEmailPrompt:
    'Your email address is not confirmed yet. Some settings and pages wait for it.',
  confirmLinkSendFailed: 'We could not send the link. Try again in a moment.',
  emailConfirmed: 'Your email address is confirmed.',
  confirmLinkInvalid:
    'This confirmation link is invalid or has expired. Your account works as before. To get a new link, sign in and choose Send a confirmation email at the top of your desk.',
  confirmLinkIncomplete:
    'This confirmation link is incomplete. Open it again from the email, or copy all of it.',
  confirmFailed: 'We could not confirm your email. Try again in a moment.',
  resetLinkInvalid: 'This reset link is invalid or has expired. Request a new one.',
  resetFailed: 'We could not reset your password. Try again in a moment.',
  resetLinkIncomplete: 'This reset link is incomplete. Request a new one.',
  resetSent: 'If an account exists, a reset link is on its way.',
  resetRequestFailed: 'We could not send that. Try again in a moment.',
  resetDone: 'Password updated. Sign in with your new password.',
  passkeyNotFound:
    "That passkey isn't saved on a KNOQRA account. Sign in with your password, then add it in Settings.",
  passkeySignInFailed: 'We could not sign you in with a passkey. Try again, or use your password.',
  passkeyAddCancelled: 'No passkey was added. Try again when you are ready.',
  passkeyAlreadyAdded: 'This device already has a passkey for your account.',
  passkeyDeviceFailed:
    "This browser couldn't make a passkey. Try another browser, or add one from your phone.",
  passkeyPasswordFirst: 'Enter your password again to add a passkey.',
  passkeyTwoFactorFirst:
    'Sign out, then sign in again with your two-factor code. Then you can add a passkey.',
  passkeyNotFresh: 'For your safety, sign out and sign in again, then add the passkey.',
  passkeyAddFailed: 'We could not add that passkey. Try again in a moment.',
  passkeyRemoveFailed: 'We could not remove that passkey. Try again in a moment.',
} as const;

/**
 * Codes for a passkey step the browser or device did not finish (lib/passkeys.ts). The server's
 * own codes come from Better Auth and apps/api/src/auth/passkeys.ts.
 */
export const PASSKEY_CANCELLED = 'PASSKEY_CANCELLED';
export const PASSKEY_ALREADY_ADDED = 'PASSKEY_ALREADY_ADDED';
export const PASSKEY_DEVICE_FAILED = 'PASSKEY_DEVICE_FAILED';

// NUL and the other C0 control characters except tab, line feed and carriage return: the same
// set as the API's `isSafeText` (apps/api/src/lib/schemas.ts), which refuses them with a 400.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const UNSAFE_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

/** A display name stays on one line (the API's `DisplayName`), also in mail apps. */
const LINE_BREAK = /[\r\n\u0085\u2028\u2029]/;

/**
 * The server's display-name rule, checked before submitting: trimmed, 1 to 120 characters
 * counted as `string.length` (as zod does), one line and no control characters. Undefined when
 * valid.
 */
export function displayNameError(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return copy.nameRequired;
  if (trimmed.length > MAX_NAME_LENGTH) return copy.nameTooLong;
  if (LINE_BREAK.test(trimmed)) return copy.nameOneLine;
  if (UNSAFE_TEXT.test(trimmed)) return copy.nameInvalidCharacters;
  return undefined;
}

/** The sign-up hook answers 400 with "Name must be ..." and no specific code. */
const NAME_REFUSED = /\bname\b/i;

export function signUpErrorMessage(error: AuthErrorLike): string {
  if (error.status === 429) return copy.tooManyAttempts;
  // The API refuses a sign-up without the consent tick (its sign-up hook in auth.ts).
  if (error.code === 'TERMS_NOT_ACCEPTED') return copy.termsRequired;
  if (error.status === 400 && NAME_REFUSED.test(error.message ?? '')) return copy.nameRejected;
  if (error.code === 'PASSWORD_TOO_LONG') return copy.passwordTooLong;
  if (error.code?.startsWith('USER_ALREADY_EXISTS')) return copy.emailTaken;
  if (error.code === 'PASSWORD_TOO_SHORT') return copy.passwordTooShort;
  if (error.code === 'INVALID_EMAIL') return copy.emailInvalid;
  return copy.signUpFailed;
}

/** The sign-up field a message belongs on, or null for a form-level error. */
export function signUpErrorField(message: string): 'name' | 'password' | 'acceptTerms' | null {
  if (message === copy.nameRejected) return 'name';
  if (message === copy.termsRequired) return 'acceptTerms';
  if (message === copy.passwordTooShort || message === copy.passwordTooLong) return 'password';
  return null;
}

export function signInErrorMessage(error: AuthErrorLike): string {
  if (error.status === 429) return copy.tooManyAttempts;
  if (error.code === 'EMAIL_NOT_VERIFIED') return copy.emailNotVerified;
  if (error.code === 'INVALID_EMAIL_OR_PASSWORD' || error.status === 401) {
    return copy.wrongCredentials;
  }
  if (error.code === 'INVALID_EMAIL') return copy.emailInvalid;
  return copy.signInFailed;
}

const TWO_FACTOR_CODE_ERRORS = new Set(['INVALID_CODE', 'INVALID_BACKUP_CODE']);
/** Better Auth's own codes for too many attempts, as an API deployed before every 429 had one shape sent them. */
const LOCKED_ERRORS = new Set(['ACCOUNT_TEMPORARILY_LOCKED', 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE']);

/** A TOTP or backup code that Better Auth would not accept: at the sign-in challenge, or the first code of a two-factor setup. */
export function twoFactorErrorMessage(error: AuthErrorLike): string {
  // A 429 carries the API's own wording, which names the wait: a minute for a rate limit, 15
  // minutes once ten wrong codes in a row have locked the account's codes.
  if (error.status === 429) return error.error?.message || copy.tooManyAttempts;
  if (error.code && LOCKED_ERRORS.has(error.code)) return copy.tooManyAttempts;
  if (error.code === 'INVALID_TWO_FACTOR_COOKIE') return copy.twoFactorExpired;
  // A code sent again after the first one signed this browser in (a slow answer, or another tab).
  // During setup, Settings, Security treats the same answer as done only after an earlier code of
  // that setup got no answer, and otherwise says it was turned on elsewhere (security-section.tsx).
  if (error.code === 'TWO_FACTOR_ALREADY_ON') return copy.twoFactorAlreadySignedIn;
  if (error.code && TWO_FACTOR_CODE_ERRORS.has(error.code)) return copy.twoFactorInvalid;
  // The first code finishes a two-factor setup, which the API allows only for a confirmed email.
  if (error.code === 'EMAIL_NOT_VERIFIED') return copy.confirmEmailFirst;
  return copy.twoFactorFailed;
}

/** A password-confirmed security action (enable, disable, new backup codes) that failed. */
export function securityErrorMessage(error: AuthErrorLike): string {
  // A 429 carries the API's own wording, which names the wait (15 minutes for locked codes).
  if (error.status === 429) return error.error?.message || copy.tooManyAttempts;
  // Turning two-factor off or new backup codes need a code typed for that change (the server's
  // TWO_FACTOR_STEP_UP switch): Settings, Security then shows the code field.
  if (error.code === 'TWO_FACTOR_CODE_REQUIRED') return copy.twoFactorCodeNeeded;
  if (error.code === 'INVALID_PASSWORD') return copy.passwordIncorrect;
  // New backup codes or turning two-factor off need a sign-in that passed two-factor.
  if (error.code === 'TWO_FACTOR_SIGN_IN_REQUIRED') return copy.twoFactorSignInFirst;
  // The API turns on two-factor only for a confirmed email address.
  if (error.code === 'EMAIL_NOT_VERIFIED') return copy.confirmEmailFirst;
  return copy.securityFailed;
}

/** Where a failed two-factor step-up's message belongs in the form. */
export type StepUpErrorField = 'password' | 'code' | 'form';

/**
 * The step-up before turning two-factor off or making new backup codes failed
 * (`POST /api/v1/me/two-factor/step-up`): the message, and the field it belongs on. The API's own
 * wording is kept for a code that is missing, not right or just used, and for the wait after too
 * many wrong codes.
 */
export function stepUpErrorMessage(error: {
  status?: number | undefined;
  code?: string | undefined;
  message?: string | undefined;
}): { field: StepUpErrorField; message: string } {
  if (error.status === 429)
    return { field: 'form', message: error.message || copy.tooManyAttempts };
  if (error.code === 'invalid_password')
    return { field: 'password', message: copy.passwordIncorrect };
  if (error.code === 'invalid_two_factor_code') {
    return { field: 'code', message: error.message || copy.twoFactorCodeWrong };
  }
  if (error.code === 'reauth_required')
    return { field: 'form', message: copy.twoFactorSignInFirst };
  // Adding a passkey from a sign-in too old to finish it.
  if (error.code === 'session_not_fresh') return { field: 'form', message: copy.passkeyNotFresh };
  // Two-factor is off now, or the server no longer asks for a code: its own wording says which.
  if (error.code === 'invalid_state') {
    return { field: 'form', message: error.message || copy.twoFactorOffElsewhere };
  }
  return { field: 'form', message: copy.securityFailed };
}

/** A passkey sign-in that did not work, or null when the person closed the prompt themselves. */
export function passkeySignInErrorMessage(error: AuthErrorLike): string | null {
  if (error.code === PASSKEY_CANCELLED) return null;
  if (error.status === 429) return copy.tooManyAttempts;
  if (error.code === 'PASSKEY_NOT_FOUND') return copy.passkeyNotFound;
  return copy.passkeySignInFailed;
}

/** Adding a passkey in Settings did not work: the password step, the device, or the server. */
export function passkeyAddErrorMessage(error: AuthErrorLike): string {
  if (error.status === 429) return copy.tooManyAttempts;
  if (error.code === 'INVALID_PASSWORD') return copy.passwordIncorrect;
  if (error.code === PASSKEY_CANCELLED) return copy.passkeyAddCancelled;
  if (error.code === PASSKEY_ALREADY_ADDED) return copy.passkeyAlreadyAdded;
  if (error.code === PASSKEY_DEVICE_FAILED) return copy.passkeyDeviceFailed;
  if (error.code === 'PASSKEY_CONFIRMATION_REQUIRED') return copy.passkeyPasswordFirst;
  if (error.code === 'PASSKEY_TWO_FACTOR_REQUIRED') return copy.passkeyTwoFactorFirst;
  // Adding a passkey needs a code typed for it (the server's TWO_FACTOR_STEP_UP switch): Settings,
  // Passkeys then shows the code field.
  if (error.code === 'TWO_FACTOR_CODE_REQUIRED') return copy.twoFactorCodeNeeded;
  if (error.code === 'SESSION_NOT_FRESH') return copy.passkeyNotFresh;
  return copy.passkeyAddFailed;
}

const CONFIRM_LINK_ERRORS = new Set(['TOKEN_EXPIRED', 'INVALID_TOKEN', 'USER_NOT_FOUND']);

/** Confirming the email address failed: a 401 means the link's token is bad or has expired. */
export function confirmErrorMessage(error: AuthErrorLike): string {
  if (error.status === 429) return copy.tooManyAttempts;
  if ((error.code && CONFIRM_LINK_ERRORS.has(error.code)) || error.status === 401) {
    return copy.confirmLinkInvalid;
  }
  return copy.confirmFailed;
}

/** The reset-password call failed: a 400 means the token is bad or used up. */
export function resetErrorMessage(error: AuthErrorLike): string {
  if (error.status === 429) return copy.tooManyAttempts;
  if (error.code === 'PASSWORD_TOO_SHORT') return copy.passwordTooShort;
  if (error.code === 'PASSWORD_TOO_LONG') return copy.passwordTooLong;
  if (error.code === 'INVALID_TOKEN' || error.status === 400) return copy.resetLinkInvalid;
  return copy.resetFailed;
}

export interface NewPasswordErrors {
  password?: string;
  confirm?: string;
}

/** Client-side check of the reset form; the server enforces the same length. */
export function validateNewPassword(password: string, confirm: string): NewPasswordErrors {
  const errors: NewPasswordErrors = {};
  if (password.length < MIN_PASSWORD_LENGTH) errors.password = copy.passwordTooShort;
  else if (password.length > MAX_PASSWORD_LENGTH) errors.password = copy.passwordTooLong;
  if (password !== confirm) errors.confirm = copy.passwordMismatch;
  return errors;
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function looksLikeEmail(value: string): boolean {
  return EMAIL_SHAPE.test(value.trim());
}
