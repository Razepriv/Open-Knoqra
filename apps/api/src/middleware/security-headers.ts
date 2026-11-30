import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../lib/context';

/** One year, the same as the Desk (apps/web/public/_headers). No subdomains, no preload list. */
export const HSTS = 'max-age=31536000';

/** JSON, XML and plain text: a browser that opens one directly runs nothing and frames nothing. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

/**
 * An HTML page with no policy of its own, such as Better Auth's error page: its inline styles, no
 * scripts, no forms, never framed. A page that needs more sets its own policy, which is kept.
 */
export const HTML_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Security headers on every API response. A header the route already set wins: the unsubscribe and
 * license pages, media files and identity documents carry their own Content-Security-Policy.
 *
 * - `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.
 * - `Content-Security-Policy`: API_CSP, or HTML_PAGE_CSP for an HTML page.
 * - `Strict-Transport-Security` on HTTPS requests only, so a local `wrangler dev` on
 *   https://localhost never pins the developer's browser for a year (plain HTTP ignores it anyway).
 *
 * CORS and cookies are untouched. A WebSocket upgrade (101) is left as it is: it has no document.
 */
export const securityHeaders = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  if (c.res.status === 101) return;
  const current = c.res.headers;
  const html = current.get('content-type')?.toLowerCase().startsWith('text/html') ?? false;
  const wanted: [string, string][] = [
    ['X-Content-Type-Options', 'nosniff'],
    ['X-Frame-Options', 'DENY'],
    ['Referrer-Policy', 'no-referrer'],
    ['Content-Security-Policy', html ? HTML_PAGE_CSP : API_CSP],
  ];
  if (new URL(c.req.url).protocol === 'https:') wanted.push(['Strict-Transport-Security', HSTS]);
  // c.header copies a finished response first, so this works on immutable ones too (a redirect,
  // a Durable Object's answer).
  for (const [name, value] of wanted) if (!current.has(name)) c.header(name, value);
});
