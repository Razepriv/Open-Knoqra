import { BRAND_URL } from '@knoqra/brand';
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../lib/context';

/**
 * The one origin allowed to read GET /api/health from a browser: the KNOQRA site, whose status page
 * shows what the API answered (ok, or degraded with the database down). Without this the browser
 * hides the reply, and a page on the site can only tell "something answered" from "nothing did".
 */
export const HEALTH_READER_ORIGIN = new URL(BRAND_URL).origin;

/**
 * CORS for GET /api/health from HEALTH_READER_ORIGIN only. No credentials, no other methods, no
 * preflight (a plain GET needs none), and no other route. Set after the handler, so a 503 carries
 * it too: that is the answer the status page most needs to read.
 */
export const healthCors = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  if (c.req.method !== 'GET') return;
  c.header('Vary', 'Origin', { append: true });
  if (c.req.header('origin') === HEALTH_READER_ORIGIN) {
    c.header('Access-Control-Allow-Origin', HEALTH_READER_ORIGIN);
  }
});
