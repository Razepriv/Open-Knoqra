import { CLOUD_ROUTES_NOT_SERVED } from './cloud-routes';
import type { ExpectedResponse } from './guards';

/**
 * Non-2xx API responses a screen shows on purpose. Each entry needs a `reason` naming the screen
 * copy that explains it. Add an entry only when the page visibly explains the status; an
 * unexplained 4xx or any 5xx fails the page guard. The one other kind is a 404 from a route only
 * KNOQRA Cloud's API serves, which the core API under test cannot answer (see cloud-routes.ts).
 */
export const EXPECTED_RESPONSES: readonly ExpectedResponse[] = [...CLOUD_ROUTES_NOT_SERVED];
