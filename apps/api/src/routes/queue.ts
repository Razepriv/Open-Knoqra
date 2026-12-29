import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { withTenant } from '@knoqra/db';
import type { AppEnv } from '../lib/context';
import { errorResponse, ok, okEnvelope } from '../lib/envelope';
import { loadCallQueue } from '../services/call-queue';

const MAX_LIMIT = 200;

export const QueueItemSchema = z
  .object({
    contactId: z.string(),
    displayName: z.string(),
    company: z.string().nullable(),
    phoneE164: z.string(),
    timezone: z.string().nullable(),
    tags: z.array(z.string()),
    score: z.number(),
    priority: z.enum(['now', 'today', 'later']),
    reasons: z.array(z.string()).openapi({ description: 'Why, strongest first.' }),
    callableNow: z.boolean(),
    opensAt: z.iso.datetime().nullable(),
    needsReview: z.boolean(),
    dueTask: z
      .object({ id: z.string(), title: z.string(), dueAt: z.iso.datetime().nullable() })
      .nullable(),
  })
  .openapi('QueueItem');

const QueueSchema = z
  .object({
    items: z.array(QueueItemSchema),
    left: z.object({
      noConsent: z.number(),
      wrongNumber: z.number(),
      coolingDown: z.number(),
      closedHours: z.number(),
    }),
  })
  .openapi('CallQueue');

const QueueQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(25),
  includeClosed: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

const queueRoute = createRoute({
  method: 'get',
  path: '/api/v1/queue',
  tags: ['queue'],
  summary: 'Who to call next, ranked, with the reason for each',
  security: [{ session: [] }],
  request: { query: QueueQuery },
  responses: {
    200: {
      description: 'The ranked call queue',
      content: { 'application/json': { schema: okEnvelope(QueueSchema) } },
    },
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization'),
  },
});

export const queue = new OpenAPIHono<AppEnv>().openapi(queueRoute, async (c) => {
  const { db, tenant } = c.var;
  const { limit, includeClosed } = c.req.valid('query');
  const result = await withTenant(db, tenant.orgId, (tx) =>
    loadCallQueue(
      tx,
      { orgId: tenant.orgId, userId: tenant.userId },
      { limit, includeClosed, fallbackZone: null },
    ),
  );
  return ok(
    c,
    {
      items: result.items.map((item) => ({
        ...item,
        tags: [...item.tags],
        opensAt: item.opensAt?.toISOString() ?? null,
        dueTask: item.dueTask
          ? { ...item.dueTask, dueAt: item.dueTask.dueAt?.toISOString() ?? null }
          : null,
      })),
      left: result.left,
    },
    200,
  );
});
