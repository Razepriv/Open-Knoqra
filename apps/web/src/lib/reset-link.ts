/** What a password reset link brought to the reset page: its token, or why it has none. */
export interface ResetLink {
  token?: string;
  error?: string;
}

/**
 * Reads a password reset link. The email's link carries the token in the fragment
 * (`/reset-password#token=…`), which a browser never sends to a server, so the token reaches no
 * request URL and no server log. Links emailed before that went through Better Auth's
 * `/api/auth/reset-password/<token>`, which redirects here with `?token=…`, or `?error=…` for a bad
 * or expired token: those still work until they expire. `hash` is the fragment, with or without
 * its `#`.
 */
export function resetLinkFrom(search: { token?: string; error?: string }, hash: string): ResetLink {
  const fragmentToken = new URLSearchParams(hash.replace(/^#/, '')).get('token') ?? '';
  const token = fragmentToken || search.token;
  return {
    ...(token ? { token } : {}),
    ...(search.error ? { error: search.error } : {}),
  };
}
