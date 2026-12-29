import type { Attribution } from './attribution';

/** The shape of an invitation token in a link; the API decides whether it is live. */
export const INVITE_TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

/** `?invite=` when it has a token's shape; anything else is dropped. */
export function inviteFromSearch(search: Record<string, unknown>): { invite?: string } {
  const value = search.invite;
  return typeof value === 'string' && INVITE_TOKEN_SHAPE.test(value) ? { invite: value } : {};
}

export interface SignUpFields {
  name: string;
  email: string;
  password: string;
  newsletter: boolean;
  acceptTerms: boolean;
}

/**
 * The sign-up request body. `inviteToken` and `attribution` (where the visitor came from, first
 * touch: lib/attribution.ts), like `newsletter` and `acceptTerms`, are not user fields: the API's
 * sign-up hook reads them (apps/api/src/auth/auth.ts).
 */
export function signUpBody(
  fields: SignUpFields,
  invite: string | undefined,
  attribution: Attribution | null = null,
): SignUpFields & { inviteToken?: string; attribution?: Attribution } {
  return {
    ...fields,
    ...(invite ? { inviteToken: invite } : {}),
    ...(attribution ? { attribution } : {}),
  };
}

/** The sign-in link's search: with an invitation it returns to the invite page after sign-in. */
export function signInSearch(invite: string | undefined): { next?: string } {
  return invite ? { next: `/invite/${invite}` } : {};
}
