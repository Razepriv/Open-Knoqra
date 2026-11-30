/** The Desk page a password reset email opens (apps/web/src/routes/reset-password.tsx). */
export const RESET_PAGE_PATH = '/reset-password';

/**
 * The link in a password reset email: the Desk's reset page with the token in the fragment
 * (`#token=…`). A browser never sends the fragment to a server, so the live token reaches no request
 * URL: not the Workers' request logs, not `wrangler tail`, not a mail scanner that fetches links.
 * The page reads it and sends it in the body of the reset request. Better Auth's own link
 * (`/api/auth/reset-password/<token>?callbackURL=…`) carried it in the path of a GET request that
 * passed through both Workers. The link names no page the request asked for: the Desk's reset page
 * is the only one a reset may open (assertResetRedirect in auth.ts).
 */
export function resetPageLink(deskOrigin: string, token: string): string {
  const link = new URL(RESET_PAGE_PATH, deskOrigin);
  link.hash = new URLSearchParams({ token }).toString();
  return link.href;
}
