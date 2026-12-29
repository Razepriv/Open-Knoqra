import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { messageStatusEvent, withTenant } from '@knoqra/db';
import { asc, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import type { AppEnv } from '../lib/context';
import { errorResponse, fail, ok, okEnvelope } from '../lib/envelope';
import { limitedResponse, limitTaker, RULES } from '../lib/rate-limit';
import { safeText } from '../lib/schemas';
import { auditMessagingAlone } from '../messaging/audit';
import {
  type MessageDetailJson,
  MessageDetailSchema,
  MessageSchema,
  TemplatePartsSchema,
} from '../messaging/json';
import { setReaction } from '../messaging/reactions';
import { loadMessageJson, previewTemplate, sendMessage } from '../messaging/send';

const MAX_BODY_LENGTH = 1600;
/** More than any approved template has (Meta allows 10 buttons and a few dozen blanks). */
const MAX_TEMPLATE_FIELDS = 40;
/**
 * Room for any value Meta allows (a link end of up to 2,000 characters): the send itself checks
 * each value against its blank and answers 422 with which one is wrong.
 */
const MAX_TEMPLATE_VALUE_LENGTH = 4000;
const MESSAGE_ID_PATTERN = /^mg_[0-9a-f]{32}$/;

const IdParam = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: 'id', in: 'path' } }),
});

const SendBody = z
  .object({
    clientMessageId: z.uuid(),
    body: safeText({ min: 1, max: MAX_BODY_LENGTH }).optional(),
    templateId: z.string().min(1).max(64).optional(),
    /**
     * With `templateId`: the values for a WhatsApp template's blanks, by the keys of the
     * template's `sendFields` (`body.1`, `header.1`, `button.0`).
     */
    templateFields: z
      .record(
        z.string().regex(/^(body|header|button)\.\d{1,3}$/),
        z.string().max(MAX_TEMPLATE_VALUE_LENGTH),
      )
      .refine((v) => Object.keys(v).length <= MAX_TEMPLATE_FIELDS, {
        message: `At most ${MAX_TEMPLATE_FIELDS} template values.`,
      })
      .optional(),
    /**
     * With `templateId`: the price the person was shown (`priceMicros` of the preview). When the
     * send's own price differs, nothing is sent or held and the answer is 409 `price_changed`.
     * Without it, the send is held at its own price as before.
     */
    expectedPriceMicros: z.number().int().nonnegative().max(1_000_000_000).optional(),
    /** A draft file uploaded to this conversation (WhatsApp); `body` becomes its caption. */
    attachmentId: z.string().min(1).max(64).optional(),
    /** A message of this conversation to quote (an inbound WhatsApp message). */
    replyToMessageId: z.string().min(1).max(64).optional(),
  })
  .refine(
    (v) =>
      v.templateId === undefined
        ? (v.body !== undefined || v.attachmentId !== undefined) &&
          v.templateFields === undefined &&
          v.expectedPriceMicros === undefined
        : v.body === undefined && v.attachmentId === undefined && v.replyToMessageId === undefined,
    {
      message:
        'Send a body or a file (optionally quoting a message), or a templateId with its values.',
    },
  )
  .openapi('SendMessage');

const TemplateFieldsSchema = SendBody.shape.templateFields;

const PreviewBody = z
  .object({
    templateId: z.string().min(1).max(64),
    /** The values typed so far for the template's blanks, as for a send. */
    templateFields: TemplateFieldsSchema,
  })
  .openapi('PreviewTemplateMessage');

const TemplatePreviewSchema = z
  .object({
    /** The body as the recipient would get it, every field and blank filled in. */
    body: z.string(),
    /** A WhatsApp template's header, footer and buttons, each link button with its link. */
    parts: TemplatePartsSchema.nullable(),
    /** What the send would hold from the wallet, in micros. */
    priceMicros: z.number().int(),
    /** True on SMS, where an included text may cover the message instead. */
    mayBeIncluded: z.boolean(),
  })
  .openapi('TemplatePreview');

const ReactionBody = z
  .object({ emoji: z.string().max(32).openapi({ description: 'One emoji; empty removes yours.' }) })
  .openapi('SetReaction');

const security = [{ session: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });

const sendRoute = createRoute({
  method: 'post',
  path: '/api/v1/conversations/{id}/messages',
  tags: ['conversations'],
  summary: 'Send a free-text or template message (idempotent on clientMessageId)',
  security,
  request: { params: IdParam, body: { required: true, content: json(SendBody) } },
  responses: {
    200: { description: 'Replay of an earlier send', content: json(okEnvelope(MessageSchema)) },
    201: { description: 'Queued (or failed) message', content: json(okEnvelope(MessageSchema)) },
    400: errorResponse('Body failed validation'),
    401: errorResponse('No valid session'),
    402: errorResponse('Not enough credit, or the message would pass the monthly spend cap'),
    404: errorResponse('No such conversation or template in the active organization'),
    409: errorResponse(
      "No active organization, or the template's price is not the one shown (price_changed)",
    ),
    422: errorResponse('Sending is blocked, paused, needs a template, or the template is unusable'),
    429: errorResponse('Too many requests'),
  },
});

const previewRoute = createRoute({
  method: 'post',
  path: '/api/v1/conversations/{id}/messages/preview',
  tags: ['conversations'],
  summary: 'The template message a send would make now, and its price (nothing is sent or held)',
  security,
  request: { params: IdParam, body: { required: true, content: json(PreviewBody) } },
  responses: {
    200: {
      description: 'The message as it would be sent',
      content: json(okEnvelope(TemplatePreviewSchema)),
    },
    400: errorResponse('Body failed validation'),
    401: errorResponse('No valid session'),
    402: errorResponse('Not used: a preview holds nothing'),
    404: errorResponse('No such conversation or template in the active organization'),
    409: errorResponse('No active organization'),
    422: errorResponse(
      'The send would be refused: blocked, paused, or a value is missing or wrong',
    ),
  },
});

const reactionRoute = createRoute({
  method: 'put',
  path: '/api/v1/messages/{id}/reaction',
  tags: ['conversations'],
  summary: "Set or remove the workspace's reaction to an inbound WhatsApp message",
  security,
  request: { params: IdParam, body: { required: true, content: json(ReactionBody) } },
  responses: {
    200: {
      description: 'The message with its reactions',
      content: json(okEnvelope(MessageSchema)),
    },
    400: errorResponse('Body failed validation'),
    401: errorResponse('No valid session'),
    404: errorResponse('No such message in the active organization'),
    409: errorResponse('No active organization'),
    422: errorResponse('Not a reactable message, too old, or sending is not allowed now'),
    429: errorResponse('Too many requests'),
  },
});

const detailRoute = createRoute({
  method: 'get',
  path: '/api/v1/messages/{id}',
  tags: ['conversations'],
  summary: 'One message with its delivery history, oldest first',
  security,
  request: { params: IdParam },
  responses: {
    200: { description: 'Message', content: json(okEnvelope(MessageDetailSchema)) },
    401: errorResponse('No valid session'),
    404: errorResponse('No such message in the active organization'),
    409: errorResponse('No active organization'),
  },
});

async function messageNotFound(c: Context<AppEnv>, id: string | null) {
  const { db, tenant } = c.var;
  await auditMessagingAlone(db, tenant, {
    action: 'message.read',
    entityType: 'message',
    outcome: 'not_found',
    entityId: id,
    metadata: id === null ? { reason: 'malformed_id' } : {},
  });
  return fail(c, 404, 'not_found', 'Message not found.');
}

export const messages = new OpenAPIHono<AppEnv>()
  .openapi(sendRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    const {
      clientMessageId,
      body,
      templateId,
      templateFields,
      expectedPriceMicros,
      attachmentId,
      replyToMessageId,
    } = c.req.valid('json');
    const result = await sendMessage(
      {
        db,
        env: c.env,
        tenant,
        // The provider send runs after the response: the message is stored and answered first.
        background: (task) => c.executionCtx.waitUntil(task),
        requestUrl: c.req.url,
      },
      id,
      templateId === undefined
        ? {
            clientMessageId,
            ...(body !== undefined ? { body } : {}),
            ...(attachmentId !== undefined ? { attachmentId } : {}),
            ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
          }
        : {
            clientMessageId,
            templateId,
            ...(templateFields ? { templateFields } : {}),
            ...(expectedPriceMicros !== undefined ? { expectedPriceMicros } : {}),
          },
    );
    if (result.kind === 'error') return fail(c, result.status, result.code, result.message);
    return ok(c, result.message, result.kind === 'created' ? 201 : 200);
  })
  .openapi(previewRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    const { templateId, templateFields } = c.req.valid('json');
    const result = await previewTemplate({ db, env: c.env, tenant }, id, {
      templateId,
      ...(templateFields ? { templateFields } : {}),
    });
    if (result.kind === 'error') return fail(c, result.status, result.code, result.message);
    return ok(c, result.preview, 200);
  })
  .openapi(reactionRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    const { emoji } = c.req.valid('json');
    const result = await setReaction(
      {
        db,
        env: c.env,
        tenant,
        background: (task) => c.executionCtx.waitUntil(task),
        takeSendLimit: limitTaker(c, RULES.message_send),
      },
      id,
      emoji.trim(),
    );
    if (result.kind === 'limited') return limitedResponse(c);
    if (result.kind === 'error') return fail(c, result.status, result.code, result.message);
    return ok(c, result.message, 200);
  })
  .openapi(detailRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    if (!MESSAGE_ID_PATTERN.test(id)) return messageNotFound(c, null);
    const detail = await withTenant(db, tenant.orgId, async (tx) => {
      const found = await loadMessageJson(tx, c.env, id);
      if (!found) return undefined;
      const history = await tx
        .select()
        .from(messageStatusEvent)
        .where(eq(messageStatusEvent.messageId, id))
        .orderBy(
          asc(messageStatusEvent.occurredAt),
          asc(messageStatusEvent.createdAt),
          asc(messageStatusEvent.id),
        );
      const statusHistory = history.map((e) => ({
        status: e.status,
        applied: e.applied,
        occurredAt: e.occurredAt.toISOString(),
        errorCode: e.errorCode,
      }));
      return { ...found, statusHistory } satisfies MessageDetailJson;
    });
    if (!detail) return messageNotFound(c, id);
    return ok(c, detail, 200);
  });
