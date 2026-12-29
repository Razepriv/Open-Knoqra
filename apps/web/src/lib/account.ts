import { api, throwIfFailed } from './api';

/**
 * Tells the API this client asks for a two-factor code when one is missing, so the answer asks
 * for it rather than telling the person to update (apps/api/src/account/second-factor.ts).
 */
export const DELETE_CODE_HEADER = 'x-knoqra-delete-code';

/**
 * Deletes the signed-in user's account (`DELETE /api/v1/me`), confirmed with their password and,
 * when the API asks for it (`invalid_two_factor_code`), a code from the authenticator app or a
 * backup code. A workspace only they use is closed; in a workspace with another owner the data
 * stays. Every session ends. Throws an ApiError: `invalid_password` or `invalid_two_factor_code` (400), `sole_owner_with_members` (409),
 * `rate_limited` (429, too many wrong codes), or `provider_unavailable` (502, nothing was deleted).
 */
export async function deleteAccount(password: string, code?: string): Promise<void> {
  throwIfFailed(
    await api.DELETE('/api/v1/me', {
      body: code ? { password, code } : { password },
      // The Desk asks for the code when the API answers that it is missing (DELETE_CODE_HEADER).
      headers: { [DELETE_CODE_HEADER]: '1' },
    }),
    'Your account could not be deleted. Try again in a moment.',
  );
}
