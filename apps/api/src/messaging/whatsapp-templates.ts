import {
  type ApprovalStatus,
  auditEvent,
  channelConnection,
  type Database,
  type MessageTemplate,
  messageTemplate,
  type Tx,
  withTenant,
} from '@knoqra/db';
import { TelnyxMessagingError, type WhatsAppTemplateRecord } from '@knoqra/providers';
import { and, eq, sql } from 'drizzle-orm';
import type { Env } from '../env';
import { logger } from '../lib/logger';
import { senderFor, syncedTelnyxNumber, telnyxMessagingClient } from './senders';

/**
 * The WhatsApp template sync: Meta's verdict on each template, read through the provider, replaces
 * the owner marking templates approved by hand. A workspace's templates are those of its WhatsApp
 * sender's business account (the WABA its synced number belongs to), and nothing else: on a
 * platform key the provider account is shared between workspaces, so every row the provider
 * returns is checked against that one account before it is stored.
 */

/** Every template is read again at least this often. */
export const TEMPLATE_FULL_SYNC_MS = 24 * 60 * 60 * 1000;
/** A paused template comes back after 3 or 6 hours: read paused ones at least hourly. */
export const TEMPLATE_PAUSED_SYNC_MS = 60 * 60 * 1000;
/** A manual "check now" within this window answers what is stored, without asking the provider. */
export const TEMPLATE_MANUAL_SYNC_MS = 30 * 1000;
/** KNOQRA's status for an account that has no template with this name and language. */
export const NOT_FOUND_STATUS = 'NOT_FOUND';
/** KNOQRA's status for a template it deleted at Meta (archived; Meta keeps the name 30 days). */
export const DELETED_STATUS = 'DELETED';

/** What KNOQRA acts on, from Meta's status. Anything unknown is not sendable. */
export function approvalOf(status: string): ApprovalStatus {
  switch (status) {
    case 'APPROVED':
      return 'approved';
    case 'REJECTED':
    case 'LIMIT_EXCEEDED':
      return 'rejected';
    case 'PAUSED':
      return 'paused';
    case 'DISABLED':
    case 'ARCHIVED':
    case 'DELETED':
    case 'PENDING_DELETION':
      return 'disabled';
    default:
      return 'pending';
  }
}

/** The text of a template's BODY component, if it has one. */
function bodyTextOf(components: readonly Record<string, unknown>[]): string | null {
  const body = components.find((c) => String(c.type ?? '').toUpperCase() === 'BODY');
  return typeof body?.text === 'string' ? body.text : null;
}

/** Meta's numbered blanks (`{{1}}`). */
const NUMBERED_BLANKS = /\{\{\s*\d+\s*\}\}/g;

/**
 * Whether a row's body mirrors Meta's BODY text, so the sync keeps it in step when the owner edits
 * the template in Meta. A row the sync imported itself (no author, linked to Meta) always follows
 * Meta: before bodies were refreshed, the sync kept the body it imported while it wrote Meta's
 * newer components, so such a body can differ from both. Any other row follows Meta when its body
 * equals Meta's text as last read, whoever wrote it, or holds only Meta's numbered blanks. A body
 * written in KNOQRA with named fields (`{{first_name}}`) is the owner's own text and is never
 * replaced.
 */
function mirrorsMetaBody(row: MessageTemplate): boolean {
  // Only the sync's insert leaves createdBy empty: the create route always sets it.
  if (row.createdBy === null && row.providerTemplateId) return true;
  const components = Array.isArray(row.whatsappComponents)
    ? (row.whatsappComponents as unknown[]).filter(
        (c): c is Record<string, unknown> => typeof c === 'object' && c !== null,
      )
    : [];
  if (bodyTextOf(components) === row.body) return true;
  const rest = row.body.replace(NUMBERED_BLANKS, '');
  return rest !== row.body && !rest.includes('{{');
}

/** The sync's view of a workspace: its live Telnyx WhatsApp sender and that number's account. */
export interface TemplateAccount {
  senderId: string;
  wabaId: string;
  templatesSyncedAt: Date | null;
}

/**
 * The workspace's live Telnyx WhatsApp sender and its number's WABA, or null: no sender, a sandbox
 * sender, a sender that cannot send live, or a number whose account the last sync did not read.
 */
export async function templateAccountOf(tx: Tx, env: Env): Promise<TemplateAccount | null> {
  const sender = await senderFor(tx, env, 'whatsapp');
  if (sender?.provider !== 'telnyx' || !sender.liveEnabled) return null;
  const number = await syncedTelnyxNumber(tx, sender.address);
  const wabaId = number?.whatsappWabaId?.trim();
  if (!wabaId) return null;
  const [row] = await tx
    .select({ templatesSyncedAt: channelConnection.templatesSyncedAt })
    .from(channelConnection)
    .where(eq(channelConnection.id, sender.id))
    .limit(1);
  return { senderId: sender.id, wabaId, templatesSyncedAt: row?.templatesSyncedAt ?? null };
}

/** Whether the workspace's templates are due a read from the provider at `now`. */
export async function templateSyncDue(
  tx: Tx,
  account: TemplateAccount,
  now: Date,
): Promise<boolean> {
  const last = account.templatesSyncedAt;
  if (!last || now.getTime() - last.getTime() >= TEMPLATE_FULL_SYNC_MS) return true;
  const [waiting] = await tx
    .select({ id: messageTemplate.id })
    .from(messageTemplate)
    .where(
      and(
        eq(messageTemplate.channel, 'whatsapp'),
        sql`${messageTemplate.archivedAt} is null`,
        // Only a template Meta knows by name can be read: one without its Meta name never is, so
        // it must not keep the workspace due on every run.
        sql`(${messageTemplate.providerTemplateId} is not null or ${messageTemplate.whatsappTemplateName} is not null)`,
        sql`(
          (${messageTemplate.approvalStatus} = 'pending'
            and coalesce(${messageTemplate.whatsappStatus}, 'PENDING') in ('PENDING', 'IN_APPEAL', 'UNKNOWN'))
          or ${messageTemplate.whatsappSyncedAt} is null
          or (${messageTemplate.approvalStatus} = 'paused'
            and ${messageTemplate.whatsappSyncedAt} <= ${new Date(now.getTime() - TEMPLATE_PAUSED_SYNC_MS)})
        )`,
      ),
    )
    .limit(1);
  return waiting !== undefined;
}

export type TemplateSyncResult =
  | { kind: 'synced'; imported: number; updated: number; notFound: number }
  | { kind: 'no_account' }
  | { kind: 'provider_error'; status: number; code: string }
  | { kind: 'changed' };

/** The display name for an imported template: its Meta name, or with its language when taken. */
function importName(record: WhatsAppTemplateRecord, taken: ReadonlySet<string>): string | null {
  for (const name of [record.name, `${record.name} (${record.language})`]) {
    if (!taken.has(name.toLowerCase())) return name;
  }
  return null;
}

/**
 * Writes one listing into the workspace's templates (inside its tenant transaction):
 * - a row already linked to a listed template (by the provider's id), or a WhatsApp row with the
 *   same Meta name and language and no link yet, takes Meta's status, category, rejection reason,
 *   quality and components, and Meta's body text when its body mirrors Meta's (mirrorsMetaBody),
 *   so its blanks follow an edit made in Meta; an archived row stays archived;
 * - a listed template with no row is imported (its Meta body, read-only), named after it;
 * - when the listing is complete, a linked or named row the account no longer has becomes
 *   `NOT_FOUND` and stops being sendable.
 */
async function applyListing(
  tx: Tx,
  orgId: string,
  wabaId: string,
  templates: readonly WhatsAppTemplateRecord[],
  complete: boolean,
  now: Date,
): Promise<{ imported: number; updated: number; notFound: number }> {
  const rows = await tx
    .select()
    .from(messageTemplate)
    .where(eq(messageTemplate.channel, 'whatsapp'))
    .for('update');
  const byProviderId = new Map(
    rows.filter((r) => r.providerTemplateId).map((r) => [r.providerTemplateId as string, r]),
  );
  const key = (name: string, language: string) => `${name}\u0000${language}`;
  const byName = new Map<string, MessageTemplate>();
  for (const r of rows) {
    if (!r.providerTemplateId && r.whatsappTemplateName && r.whatsappLanguage) {
      const k = key(r.whatsappTemplateName, r.whatsappLanguage);
      // An unarchived row wins over an archived one with the same Meta name.
      const current = byName.get(k);
      if (!current || (current.archivedAt && !r.archivedAt)) byName.set(k, r);
    }
  }
  const taken = new Set(rows.filter((r) => !r.archivedAt).map((r) => r.name.toLowerCase()));
  const seen = new Set<string>();
  let imported = 0;
  let updated = 0;

  for (const t of templates) {
    if (t.wabaId !== wabaId) continue;
    const facts = {
      providerTemplateId: t.providerTemplateId,
      whatsappWabaId: wabaId,
      whatsappCategory: t.category,
      whatsappStatus: t.status,
      whatsappRejectionReason: t.rejectionReason,
      whatsappQuality: t.quality,
      whatsappComponents: t.components,
      whatsappSyncedAt: now,
      approvalStatus: approvalOf(t.status),
    };
    const row = byProviderId.get(t.providerTemplateId) ?? byName.get(key(t.name, t.language));
    if (row) {
      seen.add(row.id);
      // Deleted here and on its way out at Meta: the listing may still show it for a while.
      if (row.whatsappStatus === DELETED_STATUS) continue;
      const metaBody = bodyTextOf(t.components);
      // Never empty a stored body for a Meta answer without body text.
      const body =
        metaBody !== null && metaBody.trim() !== '' && mirrorsMetaBody(row)
          ? { body: metaBody }
          : {};
      await tx
        .update(messageTemplate)
        .set({ ...facts, ...body, whatsappTemplateName: t.name, whatsappLanguage: t.language })
        .where(eq(messageTemplate.id, row.id));
      updated += 1;
      continue;
    }
    const name = importName(t, taken);
    if (name === null) {
      logger.warn('whatsapp_templates.import_name_taken', {
        providerTemplateId: t.providerTemplateId,
      });
      continue;
    }
    taken.add(name.toLowerCase());
    await tx.insert(messageTemplate).values({
      organizationId: orgId,
      name,
      channel: 'whatsapp',
      body: bodyTextOf(t.components) ?? '',
      whatsappTemplateName: t.name,
      whatsappLanguage: t.language,
      ...facts,
    });
    imported += 1;
  }

  let notFound = 0;
  if (complete) {
    for (const r of rows) {
      if (seen.has(r.id) || r.archivedAt) continue;
      if (!r.providerTemplateId && !(r.whatsappTemplateName && r.whatsappLanguage)) continue;
      if (r.whatsappStatus === NOT_FOUND_STATUS && r.approvalStatus === 'pending') continue;
      await tx
        .update(messageTemplate)
        .set({ whatsappStatus: NOT_FOUND_STATUS, approvalStatus: 'pending', whatsappSyncedAt: now })
        .where(eq(messageTemplate.id, r.id));
      notFound += 1;
    }
  }
  return { imported, updated, notFound };
}

/**
 * Reads the workspace's WhatsApp templates from the provider and stores Meta's verdicts. The
 * provider is called outside any transaction; the write re-checks that the sender and its account
 * are still the ones read, under a per-workspace lock, so two syncs never import twice.
 */
export async function syncWhatsAppTemplates(
  db: Database,
  env: Env,
  orgId: string,
  deps: { fetch?: typeof fetch; now?: Date; actorUserId?: string | null } = {},
): Promise<TemplateSyncResult> {
  const read = await withTenant(db, orgId, async (tx) => {
    const account = await templateAccountOf(tx, env);
    if (!account) return null;
    const client = await telnyxMessagingClient(tx, env, deps.fetch);
    return client ? { account, client } : null;
  });
  if (!read) return { kind: 'no_account' };

  let listing: Awaited<ReturnType<typeof read.client.listWhatsAppTemplates>>;
  try {
    listing = await read.client.listWhatsAppTemplates(read.account.wabaId);
  } catch (error) {
    if (!(error instanceof TelnyxMessagingError)) throw error;
    logger.warn('whatsapp_templates.list_failed', {
      orgId,
      status: error.status,
      code: error.code,
    });
    return { kind: 'provider_error', status: error.status, code: error.code };
  }

  const now = deps.now ?? new Date();
  return withTenant(db, orgId, async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`whatsapp-templates:${orgId}`}, 0))`,
    );
    const account = await templateAccountOf(tx, env);
    if (
      !account ||
      account.senderId !== read.account.senderId ||
      account.wabaId !== read.account.wabaId
    ) {
      return { kind: 'changed' } as const;
    }
    const counts = await applyListing(
      tx,
      orgId,
      account.wabaId,
      listing.templates,
      listing.complete,
      now,
    );
    await tx
      .update(channelConnection)
      .set({ templatesSyncedAt: now })
      .where(eq(channelConnection.id, account.senderId));
    if (counts.imported + counts.notFound > 0 || deps.actorUserId) {
      await tx.insert(auditEvent).values({
        organizationId: orgId,
        actorUserId: deps.actorUserId ?? null,
        entityType: 'message_template',
        action: 'template.sync',
        outcome: 'allowed',
        entityId: null,
        metadata: { ...counts, complete: listing.complete },
      });
    }
    return { kind: 'synced', ...counts } as const;
  });
}

/**
 * The cron's per-workspace step: reads the templates when they are due (a template in review, a
 * paused one, a new sender, or a day since the last read). Never throws for one workspace.
 */
export async function whatsappTemplateSyncOrg(
  db: Database,
  env: Env,
  orgId: string,
  deps: { fetch?: typeof fetch; now?: Date } = {},
): Promise<TemplateSyncResult | null> {
  if (env.PROVIDER !== 'telnyx') return null;
  const now = deps.now ?? new Date();
  const due = await withTenant(db, orgId, async (tx) => {
    const account = await templateAccountOf(tx, env);
    return account ? templateSyncDue(tx, account, now) : false;
  });
  if (!due) return null;
  return syncWhatsAppTemplates(db, env, orgId, { ...deps, now });
}
