import { describe, expect, it } from 'vitest';
import {
  confirmErrorMessage,
  copy,
  displayNameError,
  looksLikeEmail,
  MAX_NAME_LENGTH,
  resetErrorMessage,
  securityErrorMessage,
  signInErrorMessage,
  signUpErrorField,
  signUpErrorMessage,
  twoFactorErrorMessage,
  validateNewPassword,
} from './auth-errors';

describe('auth error copy', () => {
  it('maps sign-up errors to plain language', () => {
    expect(signUpErrorMessage({ code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL', status: 422 })).toBe(
      'That email is already registered.',
    );
    expect(signUpErrorMessage({ code: 'USER_ALREADY_EXISTS' })).toBe(copy.emailTaken);
    expect(signUpErrorMessage({ code: 'PASSWORD_TOO_SHORT' })).toBe('Use at least 12 characters.');
    expect(signUpErrorMessage({ code: 'INVALID_EMAIL' })).toBe(copy.emailInvalid);
    expect(signUpErrorMessage({ status: 500 })).toBe(copy.signUpFailed);
  });

  it('puts a sign-up the server refused for the missing consent tick on the checkbox', () => {
    const refused = {
      status: 400,
      code: 'TERMS_NOT_ACCEPTED',
      message: 'Accept the terms and the privacy policy to create an account',
    };
    expect(signUpErrorMessage(refused)).toBe(copy.termsRequired);
    expect(signUpErrorField(copy.termsRequired)).toBe('acceptTerms');
  });

  it('puts a name the server refused on the name field', () => {
    const refused = {
      status: 400,
      message: 'Name must be 1 to 120 characters without control characters',
    };
    expect(signUpErrorMessage(refused)).toBe(copy.nameRejected);
    expect(signUpErrorField(copy.nameRejected)).toBe('name');
    // A 400 about something else, or a name in a non-400 message, stays a form-level error.
    expect(signUpErrorMessage({ status: 400, message: 'Invalid request body' })).toBe(
      copy.signUpFailed,
    );
    expect(signUpErrorMessage({ status: 500, message: 'Name lookup failed' })).toBe(
      copy.signUpFailed,
    );
    expect(signUpErrorField(copy.signUpFailed)).toBeNull();
    expect(signUpErrorField(copy.emailTaken)).toBeNull();
    expect(signUpErrorField(copy.passwordTooShort)).toBe('password');
    expect(signUpErrorField(copy.passwordTooLong)).toBe('password');
  });

  it('checks a display name with the server rule: 1 to 120 characters, one line, no control characters', () => {
    expect(MAX_NAME_LENGTH).toBe(120);
    expect(displayNameError('Ana Silva')).toBeUndefined();
    expect(displayNameError('a'.repeat(120))).toBeUndefined();
    expect(displayNameError(`  ${'a'.repeat(120)}  `)).toBeUndefined(); // trimmed first
    expect(displayNameError('')).toBe(copy.nameRequired);
    expect(displayNameError(' \t ')).toBe(copy.nameRequired);
    expect(displayNameError('a'.repeat(121))).toBe(copy.nameTooLong);
    // UTF-16 length, as the server counts: 60 emoji are 120 units, 61 are 122.
    expect(displayNameError('\u{1F600}'.repeat(60))).toBeUndefined();
    expect(displayNameError('\u{1F600}'.repeat(61))).toBe(copy.nameTooLong);
    expect(displayNameError('Ana\u0000Silva')).toBe(copy.nameInvalidCharacters);
    expect(displayNameError('Ana\u001BSilva')).toBe(copy.nameInvalidCharacters);
    // A tab is allowed inside the name, as on the server; a line break is not.
    expect(displayNameError('Ana\tSilva')).toBeUndefined();
    expect(displayNameError('Ana\nSilva')).toBe(copy.nameOneLine);
    expect(displayNameError('Ana\rSilva')).toBe(copy.nameOneLine);
    // The other characters some mail apps show as a new line.
    expect(displayNameError('Ana\u0085Silva')).toBe(copy.nameOneLine);
    expect(displayNameError('Ana\u2028Silva')).toBe(copy.nameOneLine);
    expect(displayNameError('Ana\u2029Silva')).toBe(copy.nameOneLine);
  });

  it('flags every C0 control character the server refuses, and only those', () => {
    for (let code = 0; code < 0x20; code += 1) {
      const lineBreak = code === 0x0a || code === 0x0d;
      const expected =
        code === 0x09 ? undefined : lineBreak ? copy.nameOneLine : copy.nameInvalidCharacters;
      expect(displayNameError(`a${String.fromCharCode(code)}b`)).toBe(expected);
    }
    expect(displayNameError('a\u007Fb')).toBeUndefined();
  });

  it('explains a password over the limit', () => {
    expect(signUpErrorMessage({ code: 'PASSWORD_TOO_LONG' })).toBe('Use 128 characters or fewer.');
  });

  it('tells an unverified user to check their inbox', () => {
    expect(signInErrorMessage({ code: 'EMAIL_NOT_VERIFIED', status: 403 })).toBe(
      'Verify your email first. Check your inbox for the link.',
    );
  });

  it.each([signInErrorMessage, signUpErrorMessage])(
    'explains rate limiting on HTTP 429',
    (message) => {
      expect(message({ status: 429 })).toBe('Too many attempts. Wait a minute and try again.');
    },
  );

  it('maps sign-in errors without saying which half was wrong', () => {
    expect(signInErrorMessage({ code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 })).toBe(
      "That email and password don't match.",
    );
    expect(signInErrorMessage({ status: 401 })).toBe(copy.wrongCredentials);
    expect(signInErrorMessage({ status: 503 })).toBe(copy.signInFailed);
  });

  it('checks the rough shape of an email', () => {
    expect(looksLikeEmail(' ana@example.test ')).toBe(true);
    expect(looksLikeEmail('ana@example')).toBe(false);
    expect(looksLikeEmail('ana example.test')).toBe(false);
  });
});

describe('two-factor and reset copy', () => {
  it('explains a rejected code without more detail', () => {
    expect(twoFactorErrorMessage({ code: 'INVALID_CODE', status: 401 })).toBe(
      copy.twoFactorInvalid,
    );
    expect(twoFactorErrorMessage({ code: 'INVALID_BACKUP_CODE', status: 401 })).toBe(
      copy.twoFactorInvalid,
    );
    expect(twoFactorErrorMessage({ status: 429 })).toBe(copy.tooManyAttempts);
    expect(twoFactorErrorMessage({ code: 'ACCOUNT_TEMPORARILY_LOCKED', status: 403 })).toBe(
      copy.tooManyAttempts,
    );
    expect(twoFactorErrorMessage({ status: 500 })).toBe(copy.twoFactorFailed);
  });

  it("says how long to wait in the API's words, a lock included", () => {
    // Better Auth's client spreads the API's `rate_limited` envelope into its error object.
    const locked = {
      status: 429,
      data: null,
      error: {
        code: 'rate_limited',
        message: 'Too many wrong codes. Wait 15 minutes and try again.',
      },
    };
    expect(twoFactorErrorMessage(locked)).toBe(
      'Too many wrong codes. Wait 15 minutes and try again.',
    );
    const limited = {
      status: 429,
      error: { code: 'rate_limited', message: 'Too many requests. Wait a minute and try again.' },
    };
    expect(twoFactorErrorMessage(limited)).toBe('Too many requests. Wait a minute and try again.');
    // A 429 without the envelope (the network or an older API) keeps the Desk's own copy.
    expect(twoFactorErrorMessage({ status: 429, error: null })).toBe(copy.tooManyAttempts);
  });

  it('asks for a confirmed email when the first code of a setup is refused for it', () => {
    expect(twoFactorErrorMessage({ code: 'EMAIL_NOT_VERIFIED', status: 403 })).toBe(
      copy.confirmEmailFirst,
    );
  });

  it('says the browser is already signed in when a code comes after the first one did it', () => {
    expect(twoFactorErrorMessage({ code: 'TWO_FACTOR_ALREADY_ON', status: 403 })).toBe(
      'You are already signed in. Reload the page to go on.',
    );
  });

  it('tells the user to sign in again when the challenge itself expired', () => {
    expect(twoFactorErrorMessage({ code: 'INVALID_TWO_FACTOR_COOKIE', status: 401 })).toBe(
      copy.twoFactorExpired,
    );
  });

  it('maps a wrong password on a security action', () => {
    expect(securityErrorMessage({ code: 'INVALID_PASSWORD', status: 400 })).toBe(
      copy.passwordIncorrect,
    );
    expect(securityErrorMessage({ status: 429 })).toBe(copy.tooManyAttempts);
    expect(securityErrorMessage({ code: 'EMAIL_NOT_VERIFIED', status: 403 })).toBe(
      copy.confirmEmailFirst,
    );
    expect(securityErrorMessage({ code: 'TWO_FACTOR_SIGN_IN_REQUIRED', status: 403 })).toBe(
      copy.twoFactorSignInFirst,
    );
    expect(securityErrorMessage({ status: 500 })).toBe(copy.securityFailed);
  });

  it('treats a bad or expired confirmation token as an invalid link', () => {
    expect(confirmErrorMessage({ code: 'TOKEN_EXPIRED', status: 401 })).toBe(
      copy.confirmLinkInvalid,
    );
    expect(confirmErrorMessage({ code: 'INVALID_TOKEN', status: 401 })).toBe(
      copy.confirmLinkInvalid,
    );
    expect(confirmErrorMessage({ code: 'USER_NOT_FOUND', status: 401 })).toBe(
      copy.confirmLinkInvalid,
    );
    expect(confirmErrorMessage({ status: 429 })).toBe(copy.tooManyAttempts);
    expect(confirmErrorMessage({ status: 500 })).toBe(copy.confirmFailed);
    expect(confirmErrorMessage({ status: 0 })).toBe(copy.confirmFailed);
  });

  it('treats a bad or expired reset token as an invalid link', () => {
    expect(resetErrorMessage({ code: 'INVALID_TOKEN', status: 400 })).toBe(copy.resetLinkInvalid);
    expect(resetErrorMessage({ status: 400 })).toBe(copy.resetLinkInvalid);
    expect(resetErrorMessage({ status: 429 })).toBe(copy.tooManyAttempts);
    expect(resetErrorMessage({ code: 'PASSWORD_TOO_SHORT', status: 400 })).toBe(
      copy.passwordTooShort,
    );
    expect(resetErrorMessage({ status: 500 })).toBe(copy.resetFailed);
  });

  it('checks a new password and its confirmation', () => {
    expect(validateNewPassword('long-enough-password', 'long-enough-password')).toEqual({});
    expect(validateNewPassword('short', 'short')).toEqual({ password: copy.passwordTooShort });
    expect(validateNewPassword('long-enough-password', 'something-else-here')).toEqual({
      confirm: copy.passwordMismatch,
    });
    expect(validateNewPassword('short', 'different')).toEqual({
      password: copy.passwordTooShort,
      confirm: copy.passwordMismatch,
    });
    expect(validateNewPassword('x'.repeat(129), 'x'.repeat(129))).toEqual({
      password: copy.passwordTooLong,
    });
  });
});
