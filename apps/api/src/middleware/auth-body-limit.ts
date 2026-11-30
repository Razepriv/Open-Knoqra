import { bodyLimit } from 'hono/body-limit';
import { fail } from '../lib/envelope';

/**
 * The largest request body `/api/auth/*` takes. The largest real ones (a sign-up with the longest
 * name and password the API accepts, a password reset, a two-factor code) stay under 2 KB, and the
 * routes take requests from anyone, signed in or not: Better Auth itself reads a body of any size.
 */
export const AUTH_MAX_BODY_BYTES = 16 * 1024;

/**
 * Answers 413 `payload_too_large` for a larger body, before the rate limit, the database or Better
 * Auth sees the request. A body sent without a Content-Length is counted as it arrives.
 */
export const authBodyLimit = bodyLimit({
  maxSize: AUTH_MAX_BODY_BYTES,
  onError: (c) => fail(c, 413, 'payload_too_large', 'Request body is too large.'),
});
