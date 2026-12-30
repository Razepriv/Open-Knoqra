import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { AppEnv } from '../lib/context';
import { errorResponse, ok, okEnvelope } from '../lib/envelope';
import { editionOf } from '../license/edition';

const EditionSchema = z.object({ edition: z.enum(['cloud', 'selfhost']) }).openapi('Edition');

const getRoute = createRoute({
  method: 'get',
  // Named for the self-host license key it once reported. The path stays, so a Desk tab opened
  // before an update still finds its edition.
  path: '/api/v1/license',
  tags: ['edition'],
  summary: "This instance's edition",
  security: [{ session: [] }],
  responses: {
    200: {
      description: 'The edition',
      content: { 'application/json': { schema: okEnvelope(EditionSchema) } },
    },
    401: errorResponse('No valid session'),
  },
});

/** Tells the Desk which edition it runs on, so it shows KNOQRA Cloud's features only there. */
export const edition = new OpenAPIHono<AppEnv>().openapi(getRoute, (c) =>
  ok(c, { edition: editionOf(c.env) }, 200),
);
