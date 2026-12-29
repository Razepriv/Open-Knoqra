import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { trustedOriginsFor } from '../auth/auth';
import type { Env } from '../env';
import type { AppEnv } from '../lib/context';
import { fail } from '../lib/envelope';
import {
  REALTIME_CHECKED_HEADER,
  REALTIME_SESSION_CREATED_HEADER,
  REALTIME_SESSION_EXPIRES_HEADER,
  REALTIME_SESSION_HEADER,
  REALTIME_USER_HEADER,
} from '../lib/realtime';
import { isTrustedOrigin } from '../middleware/origin-check';

export const REALTIME_PATH = '/api/v1/realtime';

/**
 * When each upgrade passed `realtimeGuard`, before the session chain read its membership and seat.
 * The object refuses an upgrade stamped before the user was removed or paused there.
 */
const guardedAt = new WeakMap<Request, number>();

/**
 * Whether an upgrade's `Origin` may open a realtime socket. A web page must come from the Desk's
 * own origin (`BETTER_AUTH_URL`), exactly as before: another trusted web origin is not enough. The
 * mobile app is no web page and sends its app scheme as the origin (`knoqra://`, and `exp://` in
 * local development), so an app scheme that `trustedOriginsFor` lists passes too. A browser can
 * never send a non-http origin, so the CSRF defence holds.
 */
export function isRealtimeOriginAllowed(
  origin: string | undefined,
  env: Pick<Env, 'BETTER_AUTH_URL' | 'APP_ENV'>,
): boolean {
  if (origin === undefined) return false;
  if (origin === new URL(env.BETTER_AUTH_URL).origin) return true;
  if (/^https?:\/\//i.test(origin)) return false;
  return isTrustedOrigin(origin, trustedOriginsFor(env));
}

/**
 * Cheap checks for the realtime upgrade, registered before the `/api/v1/*` session chain so a
 * request that is not a WebSocket upgrade, or that comes from a foreign page, never costs a
 * database session lookup. The Origin check is the CSRF defence for WebSockets: browsers attach the
 * session cookie to cross-site upgrades and do not apply CORS to them.
 */
export const realtimeGuard = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
    c.header('upgrade', 'websocket');
    return fail(c, 426, 'validation_error', 'Expected a WebSocket upgrade.');
  }
  if (!isRealtimeOriginAllowed(c.req.header('origin'), c.env)) {
    return fail(c, 403, 'forbidden', 'This origin may not open a realtime connection.');
  }
  guardedAt.set(c.req.raw, Date.now());
  await next();
});

/**
 * `GET /api/v1/realtime`: hands the authenticated socket to the organization's OrgRealtime
 * object, tagged with the user id and bound to the session (its id, creation and expiry), so the
 * socket ends when the session does. Not part of the OpenAPI document (it is not a JSON endpoint).
 */
export const realtime = new Hono<AppEnv>().get(REALTIME_PATH, (c) => {
  const { orgId, userId } = c.var.tenant;
  const { id: sessionId, expiresAt, createdAt } = c.var.session.session;
  const stub = c.env.ORG_REALTIME.get(c.env.ORG_REALTIME.idFromName(orgId));
  return stub.fetch(
    new Request('https://do/connect', {
      headers: {
        upgrade: 'websocket',
        [REALTIME_USER_HEADER]: userId,
        [REALTIME_SESSION_HEADER]: sessionId,
        [REALTIME_SESSION_EXPIRES_HEADER]: String(new Date(expiresAt).getTime()),
        [REALTIME_SESSION_CREATED_HEADER]: String(new Date(createdAt).getTime()),
        [REALTIME_CHECKED_HEADER]: String(guardedAt.get(c.req.raw) ?? 0),
      },
    }),
  );
});
