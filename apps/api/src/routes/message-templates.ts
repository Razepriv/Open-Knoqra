import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { MESSAGING_CHANNELS, STARTER_KEYS, templatePlaceholders } from '@knoqra/core';
import { type MessageTemplate, messageTemplate, withTenant } from '@knoqra/db';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import type { AppEnv } from '../lib/context';
import { errorResponse, fail, ok, okEnvelope } from '../lib/envelope';
import { canManage } from '../lib/roles';
import { safeText } from '../lib/schemas';
import { auditMessagingAlone, insertMessagingAudit } from '../messaging/audit';
import { TemplatePartsSchema } from '../messaging/json';
import { META_FIELDS_REQUIRED } from '../messaging/send';
import { senderFor } from '../messaging/senders';
import {
  BUILDER_CATEGORIES,
  buildTemplate,
  checkDraft,
  type DraftProblem,
  draftOf,
  metaNameOf,
  type TemplateDraft,
} from '../messaging/template-builder';
import { templateBlanks, templateParts } from '../messaging/template-fields';
import { addStarters, starterOffer } from '../messaging/template-starters';
import {
  DAILY_TEMPLATE_WRITES,
  DELETED_STATUS,
  deleteTemplateAtMeta,
  editsLeftOf,
  editsOf,
  editTemplate,
  nameProblems,
  submitTemplate,
  TEMPLATE_CAP_WARNING_AT,
  templatesOnAccount,
  writesToday,
} from '../messaging/template-submit';
import {
  syncWhatsAppTemplates,
  TEMPLATE_MANUAL_SYNC_MS,
  templateAccountOf,
} from '../messaging/whatsapp-templates';

const TEMPLATE_ID_PATTERN = /^mt_[0-9a-f]{32}$/;
const UNIQUE_VIOLATION = '23505';
/** Meta template names are lowercase letters, digits and underscores. */
const META_NAME_PATTERN = /^[a-z0-9_]+$/;
/** Meta language codes: `en`, `en_US`, `fil`. */
const META_LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Z]{2})?$/;
const META_FIELDS_WHATSAPP_ONLY = 'Meta template fields are for WhatsApp templates only.';

const SendFieldSchema = z
  .object({
    /** The key the value is sent under in `templateFields` (`body.1`, `header.1`, `button.0`). */
    key: z.string(),
    part: z.enum(['header', 'body', 'button']),
    /** Names the blank by its position, such as "Blank 2 of the message". */
    label: z.string(),
    /** Meta's example value for the blank, when the template has one. */
    example: z.string().nullable(),
    maxLength: z.number().int(),
    /** For a URL button: the start of the link, which the value completes. */
    linkPrefix: z.string().nullable(),
  })
  .openapi('MessageTemplateSendField');

const DraftButtonSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('url'),
    text: safeText({ trim: false, max: 100 }),
    /** The link; it may end in one blank, `{{1}}`, typed when sending. */
    url: safeText({ trim: false, max: 2100 }),
    /** What the blank's example adds to the link. */
    example: safeText({ trim: false, max: 400 }).nullish(),
  }),
  z.object({
    type: z.literal('phone'),
    text: safeText({ trim: false, max: 100 }),
    phone: safeText({ trim: false, max: 20 }),
  }),
  z.object({ type: z.literal('quick_reply'), text: safeText({ trim: false, max: 100 }) }),
]);

/**
 * A WhatsApp template as written in the builder. The body's blanks: `{{first_name}}`, `{{name}}`
 * and `{{company}}` are filled in from the contact; numbered blanks (`{{1}}`) are typed when
 * sending. Meta gets them all as numbered blanks in order.
 */
const draftShape = {
  name: safeText({ trim: false, max: 200 }),
  category: z.enum(BUILDER_CATEGORIES),
  language: z.string().max(10),
  header: z
    .object({
      text: safeText({ trim: false, max: 200 }),
      example: safeText({ trim: false, max: 400 }).nullish(),
    })
    .nullable(),
  body: safeText({ trim: false, max: 2000 }),
  /** An example for each blank, by its name or number (`first_name`, `1`). */
  examples: z
    .record(z.string().max(20), safeText({ trim: false, max: 400 }))
    .refine((value) => Object.keys(value).length <= 40, 'Too many examples')
    .default({}),
  footer: safeText({ trim: false, max: 200 }).nullable(),
  buttons: z.array(DraftButtonSchema).max(10),
};
const DraftSchema = z.object(draftShape).openapi('WhatsAppTemplateDraft');

const DraftProblemSchema = z.object({ field: z.string(), message: z.string() });

const TemplateSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    channel: z.enum(MESSAGING_CHANNELS),
    body: z.string(),
    placeholders: z.array(z.string()),
    /**
     * `paused` and `disabled` are Meta's quality holds on a live WhatsApp template; neither can be
     * sent. A live WhatsApp template's status is read from Meta by the template sync.
     */
    approvalStatus: z.enum(['pending', 'approved', 'rejected', 'paused', 'disabled']),
    archivedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    whatsappTemplateName: z.string().nullable(),
    whatsappLanguage: z.string().nullable(),
    /** Meta's category (`marketing`, `utility`, `authentication`), once read. */
    whatsappCategory: z.string().nullable(),
    /** Meta's own status as last read, or `NOT_FOUND` when the WhatsApp account has no such template. */
    whatsappStatus: z.string().nullable(),
    /** Meta's reason for a rejection, when it gave one. */
    whatsappRejectionReason: z.string().nullable(),
    /** Meta's quality rating for the template (GREEN, YELLOW, RED, UNKNOWN). */
    whatsappQuality: z.string().nullable(),
    /** When Meta's status was last read. */
    whatsappSyncedAt: z.iso.datetime().nullable(),
    /**
     * True for a WhatsApp template read from Meta with blanks KNOQRA's contact fields don't fill
     * (numbered blanks, or a header or button with one). A client that doesn't ask for
     * `sendFields` must not offer it: the send is refused without the values.
     */
    needsFields: z.boolean(),
    /** The values to ask for before sending, in order; send them as `templateFields`. */
    sendFields: z.array(SendFieldSchema),
    /** True when the template has a blank KNOQRA can't fill in yet: it can't be sent live. */
    unsupportedFields: z.boolean(),
    /** A WhatsApp template's header, footer and buttons, blanks unfilled; null without any. */
    parts: TemplatePartsSchema.nullable(),
    /** The template as the builder edits it, or null when it has parts the builder doesn't make. */
    // Unnamed: a named schema made nullable here would make the request body nullable too.
    draft: z.object(draftShape).nullable(),
    /** Whether the builder can change it now (approved or rejected, or a sandbox template). */
    canEdit: z.boolean(),
    /** Whether it is on WhatsApp, so it can be deleted there. */
    onWhatsApp: z.boolean(),
  })
  .openapi('MessageTemplate');
type TemplateJson = z.infer<typeof TemplateSchema>;

const TemplateListSchema = z.object({ items: z.array(TemplateSchema) }).openapi('MessageTemplates');
const CreateBody = z
  .object({
    name: safeText({ min: 1, max: 60 }),
    channel: z.enum(MESSAGING_CHANNELS),
    body: safeText({ min: 1, max: 1024 }),
    /** The approved Meta template's name. Required with the language for a live (Telnyx) sender. */
    whatsappTemplateName: z.string().min(1).max(512).regex(META_NAME_PATTERN).optional(),
    /** The Meta template's language code, such as `en_US`. */
    whatsappLanguage: z.string().max(6).regex(META_LANGUAGE_PATTERN).optional(),
  })
  .openapi('CreateMessageTemplate');
type CreateInput = z.infer<typeof CreateBody>;
const ListQuery = z.object({
  channel: z.enum(MESSAGING_CHANNELS).optional(),
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});
const IdParam = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: 'id', in: 'path' } }),
});

const security = [{ session: [] }];
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });

const listRoute = createRoute({
  method: 'get',
  path: '/api/v1/messaging/templates',
  tags: ['messaging'],
  summary: 'Message templates, by name',
  security,
  request: { query: ListQuery },
  responses: {
    200: { description: 'Templates', content: json(okEnvelope(TemplateListSchema)) },
    400: errorResponse('Invalid query'),
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization'),
  },
});

const createTemplateRoute = createRoute({
  method: 'post',
  path: '/api/v1/messaging/templates',
  tags: ['messaging'],
  summary: 'Create a message template',
  security,
  request: { body: { required: true, content: json(CreateBody) } },
  responses: {
    201: { description: 'Created', content: json(okEnvelope(TemplateSchema)) },
    400: errorResponse('Invalid body or unknown placeholder'),
    401: errorResponse('No valid session'),
    409: errorResponse('A template with this name already exists'),
  },
});

const archiveRoute = createRoute({
  method: 'post',
  path: '/api/v1/messaging/templates/{id}/archive',
  tags: ['messaging'],
  summary: 'Archive a message template',
  security,
  request: { params: IdParam },
  responses: {
    200: { description: 'Archived', content: json(okEnvelope(TemplateSchema)) },
    401: errorResponse('No valid session'),
    404: errorResponse('No such template in the active organization'),
    409: errorResponse('No active organization'),
  },
});

const approveRoute = createRoute({
  method: 'post',
  path: '/api/v1/messaging/templates/{id}/approve',
  tags: ['messaging'],
  summary: 'Record that Meta approved a WhatsApp template (owners and admins)',
  security,
  request: { params: IdParam },
  responses: {
    200: { description: 'Approved', content: json(okEnvelope(TemplateSchema)) },
    401: errorResponse('No valid session'),
    403: errorResponse('Only owners and admins can approve templates'),
    404: errorResponse('No such template in the active organization'),
    409: errorResponse('No active organization'),
    422: errorResponse('Not a WhatsApp template with its Meta name and language'),
  },
});

const SyncResultSchema = z
  .object({
    /**
     * `synced`: Meta's statuses were read now. `recent`: they were read in the last 30 seconds, so
     * the stored ones are returned. `no_account`: there is no live WhatsApp sender whose account
     * is known yet. `provider_error`: the provider could not be reached; try again later.
     */
    result: z.enum(['synced', 'recent', 'no_account', 'provider_error']),
    items: z.array(TemplateSchema),
  })
  .openapi('MessageTemplateSync');

const syncRoute = createRoute({
  method: 'post',
  path: '/api/v1/messaging/templates/sync',
  tags: ['messaging'],
  summary: "Read Meta's status for the WhatsApp templates now (owners and admins)",
  security,
  responses: {
    200: { description: 'Templates, after the read', content: json(okEnvelope(SyncResultSchema)) },
    401: errorResponse('No valid session'),
    403: errorResponse('Only owners and admins can check templates'),
    409: errorResponse('No active organization'),
  },
});

const CheckBody = z
  .object({
    draft: DraftSchema,
    /** The template being changed, when it is a change. */
    templateId: z.string().max(64).optional(),
  })
  .openapi('WhatsAppTemplateCheckRequest');

const CheckResultSchema = z
  .object({
    /** Each one stops the submission, with a plain reason. */
    problems: z.array(DraftProblemSchema),
    /** Worth knowing; the template can still be submitted. */
    warnings: z.array(DraftProblemSchema),
    /** The name WhatsApp will know it by. */
    metaName: z.string(),
    /** The message with the examples in its blanks, as a WhatsApp preview shows it. */
    body: z.string(),
    /** The header, footer and buttons with the examples in their blanks. */
    parts: TemplatePartsSchema.nullable(),
    /** Changes Meta still allows this approved template now, or null. */
    editsLeft: z.number().int().nullable(),
    /** Submissions and changes left today for the workspace. */
    writesLeft: z.number().int(),
  })
  .openapi('WhatsAppTemplateCheck');

const checkRoute = createRoute({
  method: 'post',
  path: '/api/v1/messaging/templates/whatsapp/check',
  tags: ['messaging'],
  summary:
    "Check a WhatsApp template against Meta's rules before submitting it (owners and admins)",
  security,
  request: { body: { required: true, content: json(CheckBody) } },
  responses: {
    200: { description: 'The check', content: json(okEnvelope(CheckResultSchema)) },
    400: errorResponse('Invalid body'),
    401: errorResponse('No valid session'),
    403: errorResponse('Only owners and admins can write WhatsApp templates'),
    409: errorResponse('No active organization'),
  },
});

const writeResponses = {
  400: errorResponse("The template breaks one of Meta's rules"),
  401: errorResponse('No valid session'),
  403: errorResponse('Only owners and admins can write WhatsApp templates'),
  404: errorResponse('No such template in the active organization'),
  409: errorResponse('No live WhatsApp number, the name is taken, or the template is in review'),
  422: errorResponse('WhatsApp refused the template'),
  429: errorResponse("Today's template changes are used up, or Meta's limit on changes"),
  502: errorResponse('WhatsApp could not be reached'),
};

const submitRoute = createRoute({
  method: 'post',
  path: '/api/v1/messaging/templates/whatsapp',
  tags: ['messaging'],
  summary: 'Submit a new WhatsApp template to Meta for review (owners and admins)',
  security,
  request: { body: { required: true, content: json(DraftSchema) } },
  responses: {
    201: { description: 'Submitted', content: json(okEnvelope(TemplateSchema)) },
    ...writeResponses,
  },
});

const editRoute = createRoute({
  method: 'put',
  path: '/api/v1/messaging/templates/{id}/whatsapp',
  tags: ['messaging'],
  summary: 'Change a WhatsApp template; Meta reviews it again (owners and admins)',
  security,
  request: { params: IdParam, body: { required: true, content: json(DraftSchema) } },
  responses: {
    200: { description: 'Changed', content: json(okEnvelope(TemplateSchema)) },
    ...writeResponses,
  },
});

const deleteRoute = createRoute({
  method: 'delete',
  path: '/api/v1/messaging/templates/{id}/whatsapp',
  tags: ['messaging'],
  summary: 'Delete a WhatsApp template at Meta and archive it (owners and admins)',
  security,
  request: { params: IdParam },
  responses: {
    200: { description: 'Deleted', content: json(okEnvelope(TemplateSchema)) },
    ...writeResponses,
  },
});

const StartersBody = z
  .object({
    /** The starters to add; their wording is fixed in `@knoqra/core`. */
    keys: z.array(z.enum(STARTER_KEYS)).min(1).max(STARTER_KEYS.length),
    /** The business name written into the text. */
    business: safeText({ trim: false, max: 200 }),
    /** The website the follow_up link button opens; needed only for follow_up. */
    website: safeText({ trim: false, max: 500 }).nullable().optional(),
  })
  .openapi('WhatsAppStartersRequest');

const StarterResultSchema = z.object({
  key: z.enum(STARTER_KEYS),
  name: z.string(),
  outcome: z.enum(['added', 'skipped', 'failed']),
  /** Why it was skipped or failed, in plain words. */
  message: z.string().nullable(),
  /** The template, when it was added. (Optional rather than nullable: a named schema made nullable
   * here would type the whole object as nullable in the client.) */
  template: TemplateSchema.optional(),
});

const StartersResultSchema = z
  .object({ results: z.array(StarterResultSchema) })
  .openapi('WhatsAppStartersResult');

const startersRoute = createRoute({
  method: 'post',
  path: '/api/v1/messaging/templates/whatsapp/starters',
  tags: ['messaging'],
  summary: 'Add the starter WhatsApp templates an owner or admin picked',
  security,
  request: { body: { required: true, content: json(StartersBody) } },
  responses: {
    200: {
      description: 'What happened to each starter',
      content: json(okEnvelope(StartersResultSchema)),
    },
    400: errorResponse('A business name or website that cannot be used'),
    401: errorResponse('No valid session'),
    403: errorResponse('Only owners and admins can write WhatsApp templates'),
    409: errorResponse('No WhatsApp number connected'),
  },
});

const StarterOfferSchema = z
  .object({
    /** Owners and admins can add them. */
    canAdd: z.boolean(),
    connected: z.boolean(),
    live: z.boolean(),
    business: z.string(),
    starters: z.array(
      z.object({
        key: z.enum(STARTER_KEYS),
        name: z.string(),
        category: z.enum(['utility', 'marketing']),
        before: z.string(),
        after: z.string(),
        note: z.string(),
        needs: z.enum(['live', 'website']).nullable(),
        reachesUs: z.boolean(),
        present: z.boolean(),
      }),
    ),
  })
  .openapi('WhatsAppStarterOffer');

const starterOfferRoute = createRoute({
  method: 'get',
  path: '/api/v1/messaging/templates/whatsapp/starters',
  tags: ['messaging'],
  summary: 'The starter WhatsApp templates offered once WhatsApp is connected',
  security,
  responses: {
    200: { description: 'The offer', content: json(okEnvelope(StarterOfferSchema)) },
    401: errorResponse('No valid session'),
    409: errorResponse('No active organization'),
  },
});

const WRITE_FORBIDDEN = 'Only owners and admins can write WhatsApp templates.';

/** The message with each blank's example in it, as the preview shows it. */
function exampleBody(draft: TemplateDraft): string {
  return draft.body.replace(/\{\{([^{}]*)\}\}/g, (match, inner: string) => {
    const key = inner.trim();
    const value = draft.examples[key]?.trim() || CONTACT_PREVIEW[key];
    return value ? value : match;
  });
}

const CONTACT_PREVIEW: Readonly<Record<string, string>> = {
  first_name: 'Sam',
  name: 'Sam Lee',
  company: 'Acme',
};

const SYNC_FORBIDDEN = 'Only owners and admins can check templates with Meta.';
const APPROVE_FORBIDDEN = 'Only owners and admins can approve templates.';
const APPROVE_WHATSAPP_ONLY = 'Only WhatsApp templates are approved by Meta.';
const APPROVE_ARCHIVED = 'This template is archived.';
const APPROVE_META_SYNCED =
  "Meta's approval is read from your WhatsApp account automatically. Use Check with Meta to read it now.";

type ApproveOutcome =
  | { kind: 'approved'; row: MessageTemplate }
  | { kind: 'not_found' }
  | { kind: 'refused'; reason: string; message: string };

/** Why this template cannot be marked approved in Meta, or null. */
function approveProblem(row: MessageTemplate): { reason: string; message: string } | null {
  if (row.archivedAt) return { reason: 'archived', message: APPROVE_ARCHIVED };
  if (row.channel !== 'whatsapp') return { reason: 'not_whatsapp', message: APPROVE_WHATSAPP_ONLY };
  if (!row.whatsappTemplateName || !row.whatsappLanguage) {
    return { reason: 'meta_missing', message: META_FIELDS_REQUIRED };
  }
  return null;
}

function toJson(row: MessageTemplate): TemplateJson {
  const parsed = templatePlaceholders(row.body);
  const blanks =
    row.channel === 'whatsapp'
      ? templateBlanks(row.body, row.whatsappComponents)
      : { fields: [], supported: true };
  return {
    id: row.id,
    name: row.name,
    channel: row.channel,
    body: row.body,
    placeholders: parsed.ok ? parsed.value : [],
    approvalStatus: row.approvalStatus,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    whatsappTemplateName: row.whatsappTemplateName,
    whatsappLanguage: row.whatsappLanguage,
    whatsappCategory: row.whatsappCategory,
    whatsappStatus: row.whatsappStatus,
    whatsappRejectionReason: row.whatsappRejectionReason,
    whatsappQuality: row.whatsappQuality,
    whatsappSyncedAt: row.whatsappSyncedAt?.toISOString() ?? null,
    needsFields: blanks.fields.length > 0 || !blanks.supported,
    sendFields: blanks.supported ? blanks.fields : [],
    unsupportedFields: !blanks.supported,
    ...builderFacts(row),
  };
}

/** What the template builder needs to know about a template. */
function builderFacts(row: MessageTemplate) {
  if (row.channel !== 'whatsapp') {
    return { parts: null, draft: null, canEdit: false, onWhatsApp: false };
  }
  const draft = draftOf(row);
  const onWhatsApp = row.providerTemplateId !== null && row.whatsappStatus !== DELETED_STATUS;
  // On WhatsApp: Meta lets an approved or rejected template change. A sandbox template (made in
  // the builder, never on WhatsApp) can change any time.
  const changeable = onWhatsApp
    ? row.approvalStatus === 'approved' || row.approvalStatus === 'rejected'
    : row.providerTemplateId === null && row.whatsappComponents !== null;
  return {
    parts: templateParts(row.whatsappComponents, null),
    draft,
    canEdit: draft !== null && row.archivedAt === null && changeable,
    onWhatsApp,
  };
}

/**
 * Why the Meta fields are not acceptable for this template, or null. They belong to WhatsApp, come
 * as a pair, and a live (Telnyx) WhatsApp sender needs them: it sends templates by Meta name.
 */
function metaFieldsProblem(input: CreateInput, senderProvider: string | undefined): string | null {
  const hasName = input.whatsappTemplateName !== undefined;
  const hasLanguage = input.whatsappLanguage !== undefined;
  if (input.channel !== 'whatsapp') {
    return hasName || hasLanguage ? META_FIELDS_WHATSAPP_ONLY : null;
  }
  if (hasName !== hasLanguage) return META_FIELDS_REQUIRED;
  if (senderProvider === 'telnyx' && !hasName) return META_FIELDS_REQUIRED;
  return null;
}

const isUniqueViolation = (e: unknown): boolean => {
  const code = (e as { code?: string; cause?: { code?: string } } | null) ?? null;
  return code?.code === UNIQUE_VIOLATION || code?.cause?.code === UNIQUE_VIOLATION;
};

async function templateNotFound(
  c: Context<AppEnv>,
  id: string | null,
  reason?: string,
  action: 'template.archive' | 'template.approve' = 'template.archive',
) {
  const { db, tenant } = c.var;
  await auditMessagingAlone(db, tenant, {
    action,
    entityType: 'message_template',
    outcome: 'not_found',
    entityId: id,
    ...(reason ? { metadata: { reason } } : {}),
  });
  return fail(c, 404, 'not_found', 'Template not found.');
}

export const messageTemplates = new OpenAPIHono<AppEnv>()
  .openapi(listRoute, async (c) => {
    const { db, tenant } = c.var;
    const { channel, includeArchived } = c.req.valid('query');
    const rows = await withTenant(db, tenant.orgId, (tx) =>
      tx
        .select()
        .from(messageTemplate)
        .where(
          and(
            channel ? eq(messageTemplate.channel, channel) : undefined,
            includeArchived ? undefined : isNull(messageTemplate.archivedAt),
          ),
        )
        .orderBy(asc(sql`lower(${messageTemplate.name})`), asc(messageTemplate.id)),
    );
    return ok(c, { items: rows.map(toJson) }, 200);
  })
  .openapi(createTemplateRoute, async (c) => {
    const { db, tenant } = c.var;
    const input = c.req.valid('json');
    const placeholders = templatePlaceholders(input.body);
    if (!placeholders.ok) {
      const first = placeholders.error.unknown[0];
      return fail(
        c,
        400,
        'validation_error',
        `Unknown placeholder {{${first}}}. Use {{first_name}}, {{name}} or {{company}}.`,
      );
    }
    try {
      const result = await withTenant(db, tenant.orgId, async (tx) => {
        let approvalStatus: 'approved' | 'pending' = 'approved';
        const sender = input.channel === 'whatsapp' ? await senderFor(tx, c.env, 'whatsapp') : null;
        const problem = metaFieldsProblem(input, sender?.provider);
        if (problem) return { kind: 'invalid', message: problem } as const;
        if (input.channel === 'whatsapp') {
          // Live templates stay pending until an owner marks them approved in Meta.
          approvalStatus = sender?.provider === 'fake' ? 'approved' : 'pending';
        }
        const [created] = await tx
          .insert(messageTemplate)
          .values({
            organizationId: tenant.orgId,
            name: input.name,
            channel: input.channel,
            body: input.body,
            approvalStatus,
            createdBy: tenant.userId,
            whatsappTemplateName: input.whatsappTemplateName ?? null,
            whatsappLanguage: input.whatsappLanguage ?? null,
          })
          .returning();
        if (!created) throw new Error('template insert returned no row');
        await insertMessagingAudit(tx, tenant, {
          action: 'template.create',
          entityType: 'message_template',
          outcome: 'allowed',
          entityId: created.id,
          metadata: { channel: input.channel, approvalStatus },
        });
        return { kind: 'created', row: created } as const;
      });
      if (result.kind === 'invalid') return fail(c, 400, 'validation_error', result.message);
      return ok(c, toJson(result.row), 201);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      await auditMessagingAlone(db, tenant, {
        action: 'template.create',
        entityType: 'message_template',
        outcome: 'denied',
        metadata: { reason: 'duplicate_name', channel: input.channel },
      });
      return fail(c, 409, 'duplicate_template', 'A template with this name already exists.');
    }
  })
  .openapi(archiveRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    if (!TEMPLATE_ID_PATTERN.test(id)) return templateNotFound(c, null, 'malformed_id');
    const row = await withTenant(db, tenant.orgId, async (tx) => {
      const [existing] = await tx
        .select()
        .from(messageTemplate)
        .where(eq(messageTemplate.id, id))
        .for('update')
        .limit(1);
      if (!existing) return undefined;
      const [updated] = existing.archivedAt
        ? [existing]
        : await tx
            .update(messageTemplate)
            .set({ archivedAt: sql`clock_timestamp()` })
            .where(eq(messageTemplate.id, id))
            .returning();
      if (!updated) throw new Error('template update returned no row');
      await insertMessagingAudit(tx, tenant, {
        action: 'template.archive',
        entityType: 'message_template',
        outcome: 'allowed',
        entityId: id,
      });
      return updated;
    });
    if (!row) return templateNotFound(c, id);
    return ok(c, toJson(row), 200);
  })
  .openapi(approveRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    if (!canManage(tenant.role)) {
      await auditMessagingAlone(db, tenant, {
        action: 'template.approve',
        entityType: 'message_template',
        outcome: 'denied',
        entityId: TEMPLATE_ID_PATTERN.test(id) ? id : null,
        metadata: { reason: 'role' },
      });
      return fail(c, 403, 'forbidden', APPROVE_FORBIDDEN);
    }
    if (!TEMPLATE_ID_PATTERN.test(id)) {
      return templateNotFound(c, null, 'malformed_id', 'template.approve');
    }
    const result = await withTenant(db, tenant.orgId, async (tx): Promise<ApproveOutcome> => {
      const [existing] = await tx
        .select()
        .from(messageTemplate)
        .where(eq(messageTemplate.id, id))
        .for('update')
        .limit(1);
      if (!existing) return { kind: 'not_found' };
      const sender =
        existing.channel === 'whatsapp' ? await senderFor(tx, c.env, 'whatsapp') : null;
      const problem =
        sender?.provider === 'telnyx' && sender.liveEnabled
          ? { reason: 'meta_synced', message: APPROVE_META_SYNCED }
          : approveProblem(existing);
      if (problem) {
        await insertMessagingAudit(tx, tenant, {
          action: 'template.approve',
          entityType: 'message_template',
          outcome: 'denied',
          entityId: id,
          metadata: { reason: problem.reason },
        });
        return { kind: 'refused', ...problem };
      }
      const [updated] =
        existing.approvalStatus === 'approved'
          ? [existing]
          : await tx
              .update(messageTemplate)
              .set({ approvalStatus: 'approved' })
              .where(eq(messageTemplate.id, id))
              .returning();
      if (!updated) throw new Error('template update returned no row');
      await insertMessagingAudit(tx, tenant, {
        action: 'template.approve',
        entityType: 'message_template',
        outcome: 'allowed',
        entityId: id,
        metadata: { previous: existing.approvalStatus },
      });
      return { kind: 'approved', row: updated };
    });
    if (result.kind === 'not_found') return templateNotFound(c, id, undefined, 'template.approve');
    if (result.kind === 'refused') return fail(c, 422, 'validation_error', result.message);
    return ok(c, toJson(result.row), 200);
  })
  .openapi(syncRoute, async (c) => {
    const { db, tenant } = c.var;
    if (!canManage(tenant.role)) {
      await auditMessagingAlone(db, tenant, {
        action: 'template.sync',
        entityType: 'message_template',
        outcome: 'denied',
        metadata: { reason: 'role' },
      });
      return fail(c, 403, 'forbidden', SYNC_FORBIDDEN);
    }
    const state = await withTenant(db, tenant.orgId, async (tx) => {
      const account = await templateAccountOf(tx, c.env);
      if (!account) return 'no_account' as const;
      const last = account.templatesSyncedAt;
      const recent = last !== null && Date.now() - last.getTime() < TEMPLATE_MANUAL_SYNC_MS;
      return recent ? ('recent' as const) : ('due' as const);
    });
    let result: 'synced' | 'recent' | 'no_account' | 'provider_error' =
      state === 'due' ? 'synced' : state;
    if (state === 'due') {
      const outcome = await syncWhatsAppTemplates(db, c.env, tenant.orgId, {
        actorUserId: tenant.userId,
      });
      result =
        outcome.kind === 'synced'
          ? 'synced'
          : outcome.kind === 'provider_error'
            ? 'provider_error'
            : outcome.kind === 'changed'
              ? 'recent'
              : 'no_account';
    }
    const rows = await withTenant(db, tenant.orgId, (tx) =>
      tx
        .select()
        .from(messageTemplate)
        .where(and(eq(messageTemplate.channel, 'whatsapp'), isNull(messageTemplate.archivedAt)))
        .orderBy(asc(sql`lower(${messageTemplate.name})`), asc(messageTemplate.id)),
    );
    return ok(c, { result, items: rows.map(toJson) }, 200);
  })
  .openapi(checkRoute, async (c) => {
    const { db, tenant } = c.var;
    if (!canManage(tenant.role)) return fail(c, 403, 'forbidden', WRITE_FORBIDDEN);
    const { draft: input, templateId } = c.req.valid('json');
    const draft = input as TemplateDraft;
    const now = new Date();
    const checked = checkDraft(draft);
    const facts = await withTenant(db, tenant.orgId, async (tx) => {
      const existing =
        templateId && TEMPLATE_ID_PATTERN.test(templateId)
          ? (
              await tx
                .select()
                .from(messageTemplate)
                .where(eq(messageTemplate.id, templateId))
                .limit(1)
            )[0]
          : undefined;
      const names = await nameProblems(tx, draft, now, existing?.id);
      const editsLeft = existing
        ? editsLeftOf(existing, await editsOf(tx, existing.id, now))
        : null;
      return {
        names,
        editsLeft,
        writes: await writesToday(tx, now),
        onAccount: await templatesOnAccount(tx),
      };
    });
    const problems: DraftProblem[] = [...facts.names, ...checked.problems];
    let parts = null;
    if (checked.problems.length === 0) {
      const built = buildTemplate(draft);
      const headerExample = draft.header?.example?.trim();
      parts = templateParts(built.components, {
        headerParameters: headerExample ? [headerExample] : [],
        buttons: draft.buttons.flatMap((button, index) =>
          button.type === 'url' && button.url.includes('{{') && button.example?.trim()
            ? [{ index, parameters: [button.example.trim()] }]
            : [],
        ),
      });
    }
    return ok(
      c,
      {
        problems,
        warnings: [
          ...checked.warnings,
          ...(facts.onAccount >= TEMPLATE_CAP_WARNING_AT && !templateId
            ? [
                {
                  field: 'name',
                  message: `You have ${facts.onAccount} templates on your WhatsApp account. WhatsApp allows 250 until your business is verified.`,
                },
              ]
            : []),
        ],
        metaName: metaNameOf(draft.name),
        body: exampleBody(draft),
        parts,
        editsLeft: facts.editsLeft,
        writesLeft: Math.max(0, DAILY_TEMPLATE_WRITES - facts.writes),
      },
      200,
    );
  })
  .openapi(submitRoute, async (c) => {
    const { db, tenant } = c.var;
    if (!canManage(tenant.role)) {
      await auditMessagingAlone(db, tenant, {
        action: 'template.submit',
        entityType: 'message_template',
        outcome: 'denied',
        metadata: { reason: 'role' },
      });
      return fail(c, 403, 'forbidden', WRITE_FORBIDDEN);
    }
    const draft = c.req.valid('json') as TemplateDraft;
    const result = await submitTemplate(db, c.env, tenant, draft);
    if (result.kind === 'refused') return fail(c, result.status, result.code, result.message);
    return ok(c, toJson(result.row), 201);
  })
  .openapi(starterOfferRoute, async (c) => {
    const { db, tenant } = c.var;
    const offer = await starterOffer(db, c.env, tenant.orgId);
    return ok(c, { canAdd: canManage(tenant.role), ...offer }, 200);
  })
  .openapi(startersRoute, async (c) => {
    const { db, tenant } = c.var;
    if (!canManage(tenant.role)) {
      await auditMessagingAlone(db, tenant, {
        action: 'template.submit',
        entityType: 'message_template',
        outcome: 'denied',
        metadata: { reason: 'role', starters: true },
      });
      return fail(c, 403, 'forbidden', WRITE_FORBIDDEN);
    }
    const body = c.req.valid('json');
    const answer = await addStarters(db, c.env, tenant, body);
    if (answer.kind === 'refused') {
      if (answer.status === 400 || answer.status === 409) {
        return fail(c, answer.status, answer.code, answer.message);
      }
      return fail(c, 409, answer.code, answer.message);
    }
    return ok(
      c,
      {
        results: answer.results.map((result) => ({
          key: result.key,
          name: result.name,
          outcome: result.outcome,
          message: result.message,
          ...(result.row ? { template: toJson(result.row) } : {}),
        })),
      },
      200,
    );
  })
  .openapi(editRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    if (!canManage(tenant.role)) {
      await auditMessagingAlone(db, tenant, {
        action: 'template.edit',
        entityType: 'message_template',
        outcome: 'denied',
        entityId: TEMPLATE_ID_PATTERN.test(id) ? id : null,
        metadata: { reason: 'role' },
      });
      return fail(c, 403, 'forbidden', WRITE_FORBIDDEN);
    }
    if (!TEMPLATE_ID_PATTERN.test(id)) return fail(c, 404, 'not_found', 'Template not found.');
    const draft = c.req.valid('json') as TemplateDraft;
    const result = await editTemplate(db, c.env, tenant, id, draft);
    if (result.kind === 'refused') return fail(c, result.status, result.code, result.message);
    return ok(c, toJson(result.row), 200);
  })
  .openapi(deleteRoute, async (c) => {
    const { db, tenant } = c.var;
    const { id } = c.req.valid('param');
    if (!canManage(tenant.role)) {
      await auditMessagingAlone(db, tenant, {
        action: 'template.delete',
        entityType: 'message_template',
        outcome: 'denied',
        entityId: TEMPLATE_ID_PATTERN.test(id) ? id : null,
        metadata: { reason: 'role' },
      });
      return fail(c, 403, 'forbidden', WRITE_FORBIDDEN);
    }
    if (!TEMPLATE_ID_PATTERN.test(id)) return fail(c, 404, 'not_found', 'Template not found.');
    const result = await deleteTemplateAtMeta(db, c.env, tenant, id);
    if (result.kind === 'refused') return fail(c, result.status, result.code, result.message);
    return ok(c, toJson(result.row), 200);
  });
