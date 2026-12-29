import { api, throwIfFailed } from './api';

/**
 * The header that carries a step-up token to the change it opens (apps/api/src/auth/step-up.ts).
 */
export const STEP_UP_HEADER = 'x-knoqra-step-up';

/** The Better Auth answer to a two-factor change that needs a code typed for it. */
export const TWO_FACTOR_CODE_REQUIRED = 'TWO_FACTOR_CODE_REQUIRED';

export type StepUpAction = 'disable' | 'generate-backup-codes' | 'add-passkey';

/**
 * Confirms one two-factor change with the password and a current code from the authenticator app
 * or a backup code (`POST /api/v1/me/two-factor/step-up`), and returns the token to send with that
 * change as STEP_UP_HEADER. It works once, for that change, in this browser, for five minutes.
 * `code` is left out only by someone who just signed in with their last backup code and asks for
 * new ones. Throws an ApiError: `invalid_password` or `invalid_two_factor_code` (400),
 * `reauth_required` (403), `invalid_state` (409, two-factor is off), `rate_limited` (429).
 */
export async function stepUpTwoFactor(
  action: StepUpAction,
  password: string,
  code?: string,
): Promise<string> {
  const data = throwIfFailed(
    await api.POST('/api/v1/me/two-factor/step-up', {
      body: code ? { action, password, code } : { action, password },
    }),
    'We could not make that change. Try again in a moment.',
  );
  return data.token;
}
