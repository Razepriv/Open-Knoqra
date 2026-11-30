import { createMiddleware } from 'hono/factory';
import { trustedOriginsFor } from '../auth/auth';
import type { AppEnv } from '../lib/context';
import { fail } from '../lib/envelope';
import { logger } from '../lib/logger';
import { redactPath } from '../lib/redact-path';

/** Methods that only read. Every other method can change state and is checked. */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * `Sec-Fetch-Site` values a browser sends for a request its own page made, or that the person
 * started themselves (a typed address or a bookmark). `same-site` is not one of them: every
 * `*.knoqra.app` page, the marketing site included, is same-site with the Desk.
 */
const OWN_FETCH_SITES: ReadonlySet<string> = new Set(['same-origin', 'none']);

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;

function schemeOf(value: string): string | undefined {
  return SCHEME.exec(value)?.[1]?.toLowerCase();
}

/**
 * Whether an `Origin` header names one of Better Auth's trusted origins (`trustedOriginsFor`). A web
 * entry must match exactly: same scheme, host and port, as browsers serialize an origin. An app
 * scheme entry (`knoqra://`, and `exp://` in local development) matches by its scheme, as Better
 * Auth matches those entries; a browser never sends such an origin, so it cannot help a web page.
 */
export function isTrustedOrigin(origin: string, trusted: readonly string[]): boolean {
  const scheme = schemeOf(origin);
  if (!scheme) return false;
  return trusted.some((entry) => {
    const entryScheme = schemeOf(entry);
    if (entryScheme === 'http' || entryScheme === 'https') {
      try {
        return origin === new URL(entry).origin;
      } catch {
        return false;
      }
    }
    return entryScheme !== undefined && entryScheme === scheme;
  });
}

/**
 * The CSRF defence for the session API. The session cookie is SameSite=Lax, which still rides along
 * on requests from any page on the same site (every `*.knoqra.app` origin is same-site with the
 * Desk), so state-changing requests must prove where they come from:
 *
 * - An `Origin` header, when there is one, must be a trusted origin. It decides on its own, because
 *   the Desk calling the API on another subdomain is same-site, not same-origin.
 * - Without `Origin`, a browser's `Sec-Fetch-Site` must say the request came from the page's own
 *   origin (or from the person). `cross-site` and `same-site` are refused.
 * - A request with neither header is not from a browser (the mobile app, which sends its session
 *   cookie itself, or a script). Browsers attach both to every cross-origin POST, so nothing a page
 *   can make lands here, and these clients pass.
 *
 * Mounted on `/api/v1/*` ahead of the session chain, so a refused request opens no database
 * connection. Better Auth checks the origin of its own routes (`/api/auth/*`) itself, and
 * webhooks prove themselves by signature, so neither goes through this.
 */
export const originCheck = createMiddleware<AppEnv>(async (c, next) => {
  if (SAFE_METHODS.has(c.req.method.toUpperCase())) return next();

  const origin = c.req.header('origin');
  const site = c.req.header('sec-fetch-site');
  const allowed =
    origin !== undefined
      ? isTrustedOrigin(origin, trustedOriginsFor(c.env))
      : site === undefined || OWN_FETCH_SITES.has(site.toLowerCase());
  if (allowed) return next();

  logger.warn('csrf.origin_refused', {
    method: c.req.method,
    path: redactPath(c.req.path),
    origin: origin?.slice(0, 200) ?? null,
    secFetchSite: site?.slice(0, 32) ?? null,
  });
  return fail(
    c,
    403,
    'origin_not_allowed',
    'This request came from a page outside the app, so it was refused.',
  );
});
