import { organizationClient, twoFactorClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';
import { createUnauthorizedHandler, type UnauthorizedRouter } from './api';
import { checkedSessionFetch } from './session-replace';
import { classifySession, type SessionState } from './session-state';

/**
 * Better Auth on the same origin: /api/auth/* is proxied to the API (Vite in dev, a service
 * binding in production), so the session cookie is first-party.
 */
export const authClient = createAuthClient({
  baseURL: window.location.origin,
  basePath: '/api/auth',
  // Session reads wait while two-factor replaces the session cookie (lib/session-replace).
  fetchOptions: { customFetchImpl: checkedSessionFetch() },
  plugins: [organizationClient(), twoFactorClient()],
});

type SessionResult = Awaited<ReturnType<typeof authClient.getSession>>;
export type Session = NonNullable<SessionResult['data']>;

/**
 * The current session. Uses /api/auth/get-session, which also refreshes the session cookie, so
 * routes are gated on this rather than on /api/v1/me.
 *
 * While two-factor replaces the session cookie, the read waits (lib/session-replace): in this tab
 * until the call has settled or has run REPLACE_LIMIT_MS, past the lock's hold if need be, and in
 * another tab under the session lock. A read sent with the old cookie would find no session, and a
 * route guard would then send a signed-in user to sign-in.
 *
 * `unauthenticated` means the server answered that nobody is signed in. `unreachable` means it
 * could not be asked (network failure, 5xx), so routes show the outage state instead of
 * redirecting a possibly signed-in user to sign-in.
 */
export async function currentSession(): Promise<SessionState<Session>> {
  try {
    return classifySession<Session>(await authClient.getSession());
  } catch {
    return { status: 'unreachable' };
  }
}

/**
 * Whether the user is still signed in after a 401, for the 401 handler. A request sent while
 * two-factor replaced the session cookie comes back 401 though the account is signed in; the
 * session read waits for that replace to settle (see currentSession) before it asks.
 */
export async function stillSignedIn(): Promise<boolean> {
  return (await currentSession()).status === 'authenticated';
}

/**
 * The Desk's 401 handler, which main.tsx binds to the query and mutation caches. A 401 signs out
 * only once the server confirms the session ended (createUnauthorizedHandler), and it asks through
 * stillSignedIn, the same settled session read the route guards use. So a request sent while
 * two-factor replaced the session cookie comes back 401 without signing the user out, in this tab,
 * or in another tab while the replace holds the session lock (at most LOCK_HOLD_MS): the queries
 * are fetched again instead.
 */
export function createAppUnauthorizedHandler(
  router: UnauthorizedRouter,
  queryClient: { clear: () => void; invalidateQueries: () => unknown },
): (error: unknown) => void {
  return createUnauthorizedHandler(router, queryClient, stillSignedIn);
}
