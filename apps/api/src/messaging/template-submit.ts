import {
  auditEvent,
  type Database,
  type MessageTemplate,
  messageTemplate,
  type Tx,
  withTenant,
} from '@knoqra/db';
import {
  TelnyxMessagingError,
  type TelnyxMessagingProvider,
  TelnyxTemplateError,
  type WhatsAppTemplateRecord,
} from '@knoqra/providers';
import { and, count, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import type { Env } from '../env';
import type { Tenant } from '../lib/context';
import { logger } from '../lib/logger';
import { insertMessagingAudit } from './audit';
import { senderFor, telnyxMessagingClient } from './senders';
import {
  type BuiltTemplate,
  buildTemplate,
  checkDraft,
  type DraftProblem,
  metaNameOf,
  type TemplateDraft,
} from './template-builder';
import { DELETED_STATUS, type TemplateAccount, templateAccountOf } from './whatsapp-templates';

export { DELETED_STATUS };

/**
 * Submitting, changing and deleting WhatsApp templates written in the template builder. The
 * provider is called outside any transaction; the row is written afterwards under the same
 * per-workspace lock the template sync takes, so a sync running meanwhile never imports the new
 * template twice. Owners and admins only (the routes check the role).
 */

/** Our own cap on template submissions and changes, per workspace per 24 hours. */
export const DAILY_TEMPLATE_WRITES = 20;
/** Meta: an approved template can change once in 24 hours and 10 times in 30 days. */
export const EDITS_PER_DAY = 1;
export const EDITS_PER_30_DAYS = 10;
/** Meta lets a business that isn't verified keep 250 templates; a warning starts a little before. */
export const TEMPLATE_CAP_WARNING_AT = 240;
/** Meta keeps a deleted template's name for 30 days. */
export const NAME_BLOCK_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type TemplateWriteRefusal = {
  kind: 'refused';
  status: 400 | 403 | 404 | 409 | 422 | 429 | 502;
  code:
    | 'validation_error'
    | 'not_found'
    | 'not_configured'
    | 'duplicate_template'
    | 'invalid_state'
    | 'rate_limited'
    | 'provider_unavailable';
  reason: string;
  message: string;
};

export type TemplateWriteResult = { kind: 'ok'; row: MessageTemplate } | TemplateWriteRefusal;

const refusal = (
  status: TemplateWriteRefusal['status'],
  code: TemplateWriteRefusal['code'],
  reason: string,
  message: string,
): TemplateWriteRefusal => ({ kind: 'refused', status, code, reason, message });

const NOT_CONNECTED =
  'Connect a live WhatsApp number first. Templates belong to its WhatsApp account.';
const NOT_FOUND = 'Template not found.';

/** Where the template goes: Meta through the provider, or the sandbox, where it is approved at once. */
type Target =
  | { kind: 'live'; account: TemplateAccount; client: TelnyxMessagingProvider }
  | { kind: 'sandbox' };

async function targetOf(tx: Tx, env: Env, fetchImpl?: typeof fetch): Promise<Target | null> {
  const account = await templateAccountOf(tx, env);
  if (account) {
    const client = await telnyxMessagingClient(tx, env, fetchImpl);
    return client ? { kind: 'live', account, client } : null;
  }
  const sender = await senderFor(tx, env, 'whatsapp');
  return sender?.provider === 'fake' ? { kind: 'sandbox' } : null;
}

/** WhatsApp templates this workspace has on its WhatsApp account (archived and deleted ones don't count). */
export async function templatesOnAccount(tx: Tx): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(messageTemplate)
    .where(
      and(
        eq(messageTemplate.channel, 'whatsapp'),
        isNull(messageTemplate.archivedAt),
        isNotNull(messageTemplate.providerTemplateId),
      ),
    );
  return row?.n ?? 0;
}

/**
 * What counts against the daily cap and Meta's edit limits is a reservation, written under the
 * workspace's template lock before the provider is called (`template.reserve`), so writes that
 * arrive together are counted one after another and the ones over the limit never reach the
 * provider. A write the provider then refuses gives its reservation back (`template.release`).
 * Audit rows are never changed, so a release is a row of its own.
 */
type WriteKind = 'submit' | 'edit';

/** Writes reserved in the last 24 hours, net of the ones given back. */
export async function writesToday(tx: Tx, now: Date): Promise<number> {
  const since = new Date(now.getTime() - DAY_MS);
  const [reserved] = await tx
    .select({ n: count() })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.action, 'template.reserve'),
        eq(auditEvent.outcome, 'allowed'),
        gte(auditEvent.createdAt, since),
      ),
    );
  const [released] = await tx
    .select({ n: count() })
    .from(auditEvent)
    .where(and(eq(auditEvent.action, 'template.release'), gte(auditEvent.createdAt, since)));
  return Math.max(0, (reserved?.n ?? 0) - (released?.n ?? 0));
}

/**
 * Changes made to one template in the last day and the last 30 days that count against Meta's
 * limit on an approved template: only the ones made while it was approved (fixing a rejected
 * template is not limited), net of the ones the provider refused.
 */
export async function editsOf(
  tx: Tx,
  templateId: string,
  now: Date,
): Promise<{ day: number; month: number; lastAt: Date | null }> {
  const since = new Date(now.getTime() - 30 * DAY_MS);
  const rows = await tx
    .select({
      at: auditEvent.createdAt,
      action: auditEvent.action,
      previousStatus: sql<string | null>`${auditEvent.metadata}->>'previousStatus'`,
    })
    .from(auditEvent)
    .where(
      and(
        inArray(auditEvent.action, ['template.reserve', 'template.release']),
        eq(auditEvent.entityId, templateId),
        gte(auditEvent.createdAt, since),
        sql`${auditEvent.metadata}->>'kind' = 'edit'`,
        sql`${auditEvent.metadata}->>'previousStatus' = 'approved'`,
      ),
    )
    .orderBy(auditEvent.createdAt);
  // A release gives back the latest reservation before it.
  const live: Date[] = [];
  for (const row of rows) {
    if (row.action === 'template.reserve') live.push(row.at);
    else live.pop();
  }
  const dayAgo = now.getTime() - DAY_MS;
  const times = live.map((at) => at.getTime());
  return {
    day: times.filter((t) => t > dayAgo).length,
    month: times.length,
    lastAt: times.length > 0 ? new Date(Math.max(...times)) : null,
  };
}

/** Takes one of the day's writes (and, for a change, one of the template's), inside the lock. */
async function reserveWrite(
  tx: Tx,
  tenant: Tenant,
  input: { kind: WriteKind; entityId: string | null; previousStatus: string | null },
): Promise<void> {
  await insertMessagingAudit(tx, tenant, {
    action: 'template.reserve',
    entityType: 'message_template',
    outcome: 'allowed',
    entityId: input.entityId,
    metadata: { kind: input.kind, previousStatus: input.previousStatus },
  });
}

/** Gives the reservation back after the provider refused the write. */
async function releaseWrite(
  db: Database,
  tenant: Tenant,
  input: { kind: WriteKind; entityId: string | null; previousStatus: string | null },
): Promise<void> {
  await withTenant(db, tenant.orgId, (tx) =>
    insertMessagingAudit(tx, tenant, {
      action: 'template.release',
      entityType: 'message_template',
      outcome: 'allowed',
      entityId: input.entityId,
      metadata: { kind: input.kind, previousStatus: input.previousStatus },
    }),
  );
}

/** How many more changes Meta allows an approved template now (null for one in another state). */
export function editsLeftOf(
  row: Pick<MessageTemplate, 'approvalStatus'>,
  edits: { day: number; month: number },
): number | null {
  if (row.approvalStatus !== 'approved') return null;
  if (edits.day >= EDITS_PER_DAY) return 0;
  return Math.max(0, EDITS_PER_30_DAYS - edits.month);
}

/**
 * Problems with the names: KNOQRA's name in use by another template, or Meta's name (with the
 * language) still held at Meta by one of this workspace's templates, or deleted there in the last
 * 30 days. `exceptId` is the template being changed.
 */
export async function nameProblems(
  tx: Tx,
  draft: Pick<TemplateDraft, 'name' | 'language'>,
  now: Date,
  exceptId?: string,
): Promise<DraftProblem[]> {
  const problems: DraftProblem[] = [];
  const name = draft.name.trim();
  const metaName = metaNameOf(name);
  if (name !== '') {
    const [taken] = await tx
      .select({ id: messageTemplate.id })
      .from(messageTemplate)
      .where(
        and(
          eq(messageTemplate.channel, 'whatsapp'),
          isNull(messageTemplate.archivedAt),
          sql`lower(${messageTemplate.name}) = lower(${name})`,
          exceptId ? ne(messageTemplate.id, exceptId) : undefined,
        ),
      )
      .limit(1);
    if (taken) {
      problems.push({ field: 'name', message: 'Another WhatsApp template has this name.' });
    }
  }
  // A change keeps the name Meta knows it by: only a new template needs a free Meta name.
  if (exceptId || metaName === '') return problems;
  const held = await tx
    .select({
      archivedAt: messageTemplate.archivedAt,
      status: messageTemplate.whatsappStatus,
    })
    .from(messageTemplate)
    .where(
      and(
        eq(messageTemplate.channel, 'whatsapp'),
        eq(messageTemplate.whatsappTemplateName, metaName),
        eq(messageTemplate.whatsappLanguage, draft.language),
      ),
    );
  const blocked = held.some((row) => {
    if (row.status === 'NOT_FOUND') return false;
    if (row.archivedAt === null || row.status !== DELETED_STATUS) return true;
    return now.getTime() - row.archivedAt.getTime() < NAME_BLOCK_MS;
  });
  if (blocked) {
    problems.push({
      field: 'name',
      message: `WhatsApp already has a template called ${metaName} in this language, or had one in the last 30 days. Pick another name.`,
    });
  }
  return problems;
}

/**
 * Whether a failed provider call gives its place back: only when nothing can have reached WhatsApp,
 * which is a definite refusal (4xx, 5xx) or a request that never left (`network_error`). A timeout,
 * or an answer that can't be read, may have gone through, so it keeps its place.
 */
function neverReached(error: TelnyxMessagingError): boolean {
  return error.status >= 400 || (error.status === 0 && error.code === 'network_error');
}

/** What a provider refusal means for the person writing the template. */
function providerRefusal(error: TelnyxMessagingError): TemplateWriteRefusal {
  if (error.status >= 200 && error.status < 300) {
    // WhatsApp took the request, but its answer can't be read: the template may well exist.
    return refusal(
      502,
      'provider_unavailable',
      'provider_unreadable',
      "WhatsApp answered, but we couldn't read the answer. Use Check with Meta in a few minutes: the template may have gone through.",
    );
  }
  if (error.status === 0) {
    return refusal(
      502,
      'provider_unavailable',
      `provider_${error.code}`,
      "WhatsApp didn't answer in time. Use Check with Meta in a few minutes: the template may have gone through.",
    );
  }
  if (error.status >= 500 || error.status === 401 || error.status === 403) {
    return refusal(
      502,
      'provider_unavailable',
      'provider_error',
      "We couldn't reach WhatsApp. Try again in a few minutes.",
    );
  }
  if (error.status === 429) {
    return refusal(
      429,
      'rate_limited',
      'provider_rate_limited',
      'WhatsApp is taking too many template changes right now. Try again in a few minutes.',
    );
  }
  const detail = error instanceof TelnyxTemplateError ? error.detail : null;
  return refusal(
    422,
    'validation_error',
    'provider_refused',
    detail
      ? `WhatsApp refused this template: ${detail}`
      : 'WhatsApp refused this template. Check the wording and the buttons, then try again.',
  );
}

/** The facts from the provider's answer, for the stored row. */
function factsOf(
  record: WhatsAppTemplateRecord | null,
  built: BuiltTemplate,
  draft: TemplateDraft,
) {
  return {
    whatsappCategory: record?.category ?? draft.category,
    whatsappStatus: record?.status ?? 'PENDING',
    whatsappRejectionReason: null,
    whatsappComponents:
      record && record.components.length > 0 ? record.components : built.components,
    // Unread: the template sync reads Meta's verdict on its next run.
    whatsappSyncedAt: null,
  };
}

async function lockTemplates(tx: Tx, orgId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`whatsapp-templates:${orgId}`}, 0))`,
  );
}

const isUniqueViolation = (e: unknown): boolean => {
  const error = (e as { code?: string; cause?: { code?: string } } | null) ?? null;
  return error?.code === '23505' || error?.cause?.code === '23505';
};

interface Deps {
  fetch?: typeof fetch;
  now?: Date;
}

/** Audits a refusal in its own transaction and passes it on. */
async function refused(
  db: Database,
  tenant: Tenant,
  action: 'template.submit' | 'template.edit' | 'template.delete',
  entityId: string | null,
  result: TemplateWriteRefusal,
): Promise<TemplateWriteRefusal> {
  await withTenant(db, tenant.orgId, (tx) =>
    insertMessagingAudit(tx, tenant, {
      action,
      entityType: 'message_template',
      outcome: 'denied',
      entityId,
      metadata: { reason: result.reason },
    }),
  );
  return result;
}

/** Submits a new template to Meta (or makes it in the sandbox). */
export async function submitTemplate(
  db: Database,
  env: Env,
  tenant: Tenant,
  draft: TemplateDraft,
  deps: Deps = {},
): Promise<TemplateWriteResult> {
  const now = deps.now ?? new Date();
  const checked = checkDraft(draft);
  const first = checked.problems[0];
  if (first) {
    return refused(
      db,
      tenant,
      'template.submit',
      null,
      refusal(400, 'validation_error', 'invalid_draft', first.message),
    );
  }
  const built = buildTemplate(draft);
  const prepared = await withTenant(db, tenant.orgId, async (tx) => {
    // Under the lock, so writes that arrive together are counted one after another.
    await lockTemplates(tx, tenant.orgId);
    const target = await targetOf(tx, env, deps.fetch);
    if (!target) return refusal(409, 'not_configured', 'no_account', NOT_CONNECTED);
    const names = await nameProblems(tx, draft, now);
    if (names[0]) return refusal(409, 'duplicate_template', 'name_taken', names[0].message);
    if ((await writesToday(tx, now)) >= DAILY_TEMPLATE_WRITES) {
      return refusal(
        429,
        'rate_limited',
        'daily_cap',
        `You can submit or change ${DAILY_TEMPLATE_WRITES} templates a day. Try again tomorrow.`,
      );
    }
    await reserveWrite(tx, tenant, { kind: 'submit', entityId: null, previousStatus: null });
    return target;
  });
  if (prepared.kind === 'refused') {
    return refused(db, tenant, 'template.submit', null, prepared);
  }

  let record: WhatsAppTemplateRecord | null = null;
  if (prepared.kind === 'live') {
    try {
      record = await prepared.client.createWhatsAppTemplate({
        wabaId: prepared.account.wabaId,
        name: built.metaName,
        category: draft.category === 'marketing' ? 'MARKETING' : 'UTILITY',
        language: draft.language,
        components: built.components,
      });
    } catch (error) {
      const place = { kind: 'submit', entityId: null, previousStatus: null } as const;
      if (!(error instanceof TelnyxMessagingError)) {
        // Not a provider answer: the call can't be said to have gone through.
        await releaseWrite(db, tenant, place);
        throw error;
      }
      logger.warn('whatsapp_templates.submit_failed', {
        orgId: tenant.orgId,
        status: error.status,
        code: error.code,
      });
      if (neverReached(error)) await releaseWrite(db, tenant, place);
      return refused(db, tenant, 'template.submit', null, providerRefusal(error));
    }
  }

  try {
    const row = await withTenant(db, tenant.orgId, async (tx) => {
      await lockTemplates(tx, tenant.orgId);
      const values = {
        name: draft.name.trim(),
        body: built.storedBody,
        createdBy: tenant.userId,
        whatsappTemplateName: built.metaName,
        whatsappLanguage: draft.language,
        ...(record
          ? {
              approvalStatus: 'pending' as const,
              providerTemplateId: record.providerTemplateId,
              whatsappWabaId: record.wabaId,
              ...factsOf(record, built, draft),
            }
          : {
              // The sandbox has no Meta: the template is approved at once, as sandbox ones are.
              approvalStatus: 'approved' as const,
              whatsappCategory: draft.category,
              whatsappComponents: built.components,
            }),
      };
      // A sync that ran since the submission may have imported it already: take that row over.
      const [imported] = record
        ? await tx
            .select({ id: messageTemplate.id })
            .from(messageTemplate)
            .where(eq(messageTemplate.providerTemplateId, record.providerTemplateId))
            .limit(1)
        : [];
      const [saved] = imported
        ? await tx
            .update(messageTemplate)
            .set({ ...values, archivedAt: null })
            .where(eq(messageTemplate.id, imported.id))
            .returning()
        : await tx
            .insert(messageTemplate)
            .values({ organizationId: tenant.orgId, channel: 'whatsapp', ...values })
            .returning();
      if (!saved) throw new Error('template write returned no row');
      await insertMessagingAudit(tx, tenant, {
        action: 'template.submit',
        entityType: 'message_template',
        outcome: 'allowed',
        entityId: saved.id,
        metadata: {
          category: draft.category,
          language: draft.language,
          sandbox: record === null,
        },
      });
      return saved;
    });
    return { kind: 'ok', row };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Taken in KNOQRA meanwhile. Meta has the template: the sync imports it under its Meta name.
    return refused(
      db,
      tenant,
      'template.submit',
      null,
      refusal(
        409,
        'duplicate_template',
        'duplicate_name',
        'Another template took this name meanwhile. WhatsApp has yours: it shows up under its WhatsApp name after the next check.',
      ),
    );
  }
}

/** Why this template can't be changed in the builder now, or null. */
function editProblem(row: MessageTemplate, draft: TemplateDraft): TemplateWriteRefusal | null {
  if (row.archivedAt) {
    return refusal(409, 'invalid_state', 'archived', 'This template is archived.');
  }
  if (row.approvalStatus === 'pending') {
    return refusal(
      409,
      'invalid_state',
      'in_review',
      'Meta is still reviewing this template. You can change it once it is approved or rejected.',
    );
  }
  if (row.approvalStatus === 'paused' || row.approvalStatus === 'disabled') {
    return refusal(
      409,
      'invalid_state',
      `template_${row.approvalStatus}`,
      'Meta holds this template back, so it can’t be changed. Make a new one instead.',
    );
  }
  if (draft.category !== row.whatsappCategory) {
    return refusal(
      400,
      'validation_error',
      'category_changed',
      "A template's category can't change. Make a new template instead.",
    );
  }
  if (draft.language !== row.whatsappLanguage) {
    return refusal(
      400,
      'validation_error',
      'language_changed',
      "A template's language can't change. Make a new template instead.",
    );
  }
  return null;
}

/** Changes a template written in the builder: Meta reviews it again. */
export async function editTemplate(
  db: Database,
  env: Env,
  tenant: Tenant,
  templateId: string,
  draft: TemplateDraft,
  deps: Deps = {},
): Promise<TemplateWriteResult> {
  const now = deps.now ?? new Date();
  const checked = checkDraft(draft);
  const first = checked.problems[0];
  if (first) {
    return refused(
      db,
      tenant,
      'template.edit',
      templateId,
      refusal(400, 'validation_error', 'invalid_draft', first.message),
    );
  }
  const built = buildTemplate(draft);
  const prepared = await withTenant(db, tenant.orgId, async (tx) => {
    // Under the lock, before the template is read, so changes that arrive together are counted
    // one after another and each sees the last one's reservation.
    await lockTemplates(tx, tenant.orgId);
    const [row] = await tx
      .select()
      .from(messageTemplate)
      .where(and(eq(messageTemplate.id, templateId), eq(messageTemplate.channel, 'whatsapp')))
      .limit(1);
    if (!row) return refusal(404, 'not_found', 'not_found', NOT_FOUND);
    const target = await targetOf(tx, env, deps.fetch);
    if (!target) return refusal(409, 'not_configured', 'no_account', NOT_CONNECTED);
    const problem = editProblem(row, draft);
    if (problem) return problem;
    if (target.kind === 'live') {
      if (!row.providerTemplateId) {
        return refusal(
          409,
          'invalid_state',
          'not_on_whatsapp',
          "This template isn't on WhatsApp yet, so it can't be changed there.",
        );
      }
      // Only the workspace's own account: never a template of another account it once had.
      if (row.whatsappWabaId !== target.account.wabaId) {
        return refusal(404, 'not_found', 'other_account', NOT_FOUND);
      }
      const edits = await editsOf(tx, row.id, now);
      if (editsLeftOf(row, edits) === 0) {
        return refusal(
          429,
          'rate_limited',
          'meta_edit_limit',
          edits.day >= EDITS_PER_DAY
            ? 'Meta allows one change a day to an approved template. Try again tomorrow.'
            : 'Meta allows 10 changes a month to an approved template. Make a new template instead.',
        );
      }
    } else if (row.providerTemplateId) {
      return refusal(404, 'not_found', 'other_account', NOT_FOUND);
    }
    const names = await nameProblems(tx, draft, now, row.id);
    if (names[0]) return refusal(409, 'duplicate_template', 'name_taken', names[0].message);
    if ((await writesToday(tx, now)) >= DAILY_TEMPLATE_WRITES) {
      return refusal(
        429,
        'rate_limited',
        'daily_cap',
        `You can submit or change ${DAILY_TEMPLATE_WRITES} templates a day. Try again tomorrow.`,
      );
    }
    await reserveWrite(tx, tenant, {
      kind: 'edit',
      entityId: row.id,
      previousStatus: row.approvalStatus,
    });
    return { target, row };
  });
  if ('kind' in prepared && prepared.kind === 'refused') {
    return refused(db, tenant, 'template.edit', templateId, prepared);
  }
  const { target, row } = prepared as { target: Target; row: MessageTemplate };
  const reservation = {
    kind: 'edit',
    entityId: row.id,
    previousStatus: row.approvalStatus,
  } as const;

  let record: WhatsAppTemplateRecord | null = null;
  if (target.kind === 'live' && row.providerTemplateId) {
    try {
      record = await target.client.updateWhatsAppTemplate(row.providerTemplateId, {
        components: built.components,
      });
    } catch (error) {
      if (!(error instanceof TelnyxMessagingError)) {
        await releaseWrite(db, tenant, reservation);
        throw error;
      }
      logger.warn('whatsapp_templates.edit_failed', {
        orgId: tenant.orgId,
        status: error.status,
        code: error.code,
      });
      if (neverReached(error)) await releaseWrite(db, tenant, reservation);
      return refused(db, tenant, 'template.edit', templateId, providerRefusal(error));
    }
  }

  try {
    const saved = await withTenant(db, tenant.orgId, async (tx) => {
      await lockTemplates(tx, tenant.orgId);
      const [updated] = await tx
        .update(messageTemplate)
        .set({
          name: draft.name.trim(),
          body: built.storedBody,
          ...(target.kind === 'live'
            ? { approvalStatus: 'pending' as const, ...factsOf(record, built, draft) }
            : { whatsappComponents: built.components }),
        })
        .where(eq(messageTemplate.id, templateId))
        .returning();
      if (!updated) throw new Error('template update returned no row');
      await insertMessagingAudit(tx, tenant, {
        action: 'template.edit',
        entityType: 'message_template',
        outcome: 'allowed',
        entityId: templateId,
        metadata: { sandbox: target.kind === 'sandbox', previousStatus: row.approvalStatus },
      });
      return updated;
    });
    return { kind: 'ok', row: saved };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return refused(
      db,
      tenant,
      'template.edit',
      templateId,
      refusal(
        409,
        'duplicate_template',
        'duplicate_name',
        'Another WhatsApp template has this name.',
      ),
    );
  }
}

/** Deletes a template at Meta and archives it here. Meta keeps its name for 30 days. */
export async function deleteTemplateAtMeta(
  db: Database,
  env: Env,
  tenant: Tenant,
  templateId: string,
  deps: Deps = {},
): Promise<TemplateWriteResult> {
  const prepared = await withTenant(db, tenant.orgId, async (tx) => {
    const [row] = await tx
      .select()
      .from(messageTemplate)
      .where(and(eq(messageTemplate.id, templateId), eq(messageTemplate.channel, 'whatsapp')))
      .limit(1);
    if (!row) return refusal(404, 'not_found', 'not_found', NOT_FOUND);
    if (!row.providerTemplateId || row.whatsappStatus === DELETED_STATUS) {
      return refusal(
        409,
        'invalid_state',
        'not_on_whatsapp',
        "This template isn't on WhatsApp. Archive it instead.",
      );
    }
    const account = await templateAccountOf(tx, env);
    const client = account ? await telnyxMessagingClient(tx, env, deps.fetch) : null;
    if (!account || !client) return refusal(409, 'not_configured', 'no_account', NOT_CONNECTED);
    if (row.whatsappWabaId !== account.wabaId) {
      return refusal(404, 'not_found', 'other_account', NOT_FOUND);
    }
    return { row, client, providerTemplateId: row.providerTemplateId };
  });
  if ('kind' in prepared && prepared.kind === 'refused') {
    return refused(db, tenant, 'template.delete', templateId, prepared);
  }
  const { client, providerTemplateId } = prepared as {
    client: TelnyxMessagingProvider;
    providerTemplateId: string;
  };
  let outcome: 'deleted' | 'not_found';
  try {
    outcome = await client.deleteWhatsAppTemplate(providerTemplateId);
  } catch (error) {
    if (!(error instanceof TelnyxMessagingError)) throw error;
    logger.warn('whatsapp_templates.delete_failed', {
      orgId: tenant.orgId,
      status: error.status,
      code: error.code,
    });
    return refused(db, tenant, 'template.delete', templateId, providerRefusal(error));
  }
  const row = await withTenant(db, tenant.orgId, async (tx) => {
    await lockTemplates(tx, tenant.orgId);
    const [updated] = await tx
      .update(messageTemplate)
      .set({
        // Meta's 30 days start now, whenever it was archived here.
        archivedAt: sql`clock_timestamp()`,
        whatsappStatus: DELETED_STATUS,
        approvalStatus: 'disabled',
      })
      .where(eq(messageTemplate.id, templateId))
      .returning();
    if (!updated) throw new Error('template update returned no row');
    await insertMessagingAudit(tx, tenant, {
      action: 'template.delete',
      entityType: 'message_template',
      outcome: 'allowed',
      entityId: templateId,
      metadata: { provider: outcome },
    });
    return updated;
  });
  return { kind: 'ok', row };
}
