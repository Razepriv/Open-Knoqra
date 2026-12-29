import {
  STARTER_BUTTON_TEXT,
  STARTER_KEYS,
  STARTERS,
  type StarterKey,
  starterBusinessProblem,
  starterOf,
  starterPreviewParts,
  starterWebsite,
} from '@knoqra/core';
import {
  type Database,
  type MessageTemplate,
  messageTemplate,
  organization,
  phoneNumber,
  withTenant,
} from '@knoqra/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { Env } from '../env';
import type { Tenant } from '../lib/context';
import { SANDBOX_PREFIX, senderFor } from './senders';
import { metaNameOf, type TemplateDraft } from './template-builder';
import { nameProblems, submitTemplate, type TemplateWriteRefusal } from './template-submit';
import {
  syncWhatsAppTemplates,
  TEMPLATE_MANUAL_SYNC_MS,
  templateAccountOf,
} from './whatsapp-templates';

/**
 * Adds the starter templates an owner or admin picked (`@knoqra/core` has their wording). They are
 * never sent unasked. A due template sync runs first and commits on its own, so a name the
 * WhatsApp account already has is imported and then skipped; each starter then goes through the
 * builder's own submission, with its checks, limits and audit.
 */

const E164 = /^\+[1-9]\d{6,14}$/;

export interface StarterRequest {
  keys: readonly StarterKey[];
  business: string;
  website?: string | null | undefined;
}

export interface StarterResult {
  key: StarterKey;
  name: string;
  outcome: 'added' | 'skipped' | 'failed';
  message: string | null;
  row: MessageTemplate | null;
}

export type StarterAnswer = { kind: 'ok'; results: StarterResult[] } | TemplateWriteRefusal;

const refusal = (
  status: TemplateWriteRefusal['status'],
  code: TemplateWriteRefusal['code'],
  reason: string,
  message: string,
): TemplateWriteRefusal => ({ kind: 'refused', status, code, reason, message });

/** A starter as a builder draft, or why it can't be made. */
export function starterDraft(
  key: StarterKey,
  business: string,
  links: { website: string | null; phone: string | null },
): TemplateDraft | string {
  const starter = starterOf(key);
  if (!starter) return 'Unknown starter.';
  const buttons: TemplateDraft['buttons'] = [];
  if (starter.button === 'call') {
    if (!links.phone) return 'The call button needs a live WhatsApp number to call.';
    buttons.push({ type: 'phone', text: STARTER_BUTTON_TEXT.call, phone: links.phone });
  }
  if (starter.button === 'link') {
    if (!links.website) return 'Add your website for the "See details" button.';
    buttons.push({
      type: 'url',
      text: STARTER_BUTTON_TEXT.link,
      url: `${links.website}/{{1}}`,
      example: 'details',
    });
  }
  return {
    name: starter.name,
    category: starter.category,
    language: 'en',
    header: null,
    body: starter.body(business.trim()),
    examples: { ...starter.examples },
    footer: null,
    buttons,
  };
}

export async function addStarters(
  db: Database,
  env: Env,
  tenant: Tenant,
  request: StarterRequest,
  deps: { fetch?: typeof fetch; now?: Date } = {},
): Promise<StarterAnswer> {
  const now = deps.now ?? new Date();
  const business = request.business.trim();
  const businessProblem = starterBusinessProblem(business);
  if (businessProblem) return refusal(400, 'validation_error', 'business', businessProblem);
  const keys = STARTER_KEYS.filter((key) => request.keys.includes(key));
  if (keys.length === 0) {
    return refusal(400, 'validation_error', 'no_starters', 'Pick at least one starter.');
  }
  let website: string | null = null;
  if (keys.includes('follow_up')) {
    const site = starterWebsite(request.website ?? '');
    if (!site.ok) return refusal(400, 'validation_error', 'website', site.reason);
    website = site.origin;
  }

  const facts = await withTenant(db, tenant.orgId, async (tx) => {
    const account = await templateAccountOf(tx, env);
    const sender = await senderFor(tx, env, 'whatsapp');
    if (!account && sender?.provider !== 'fake') return null;
    const address = sender?.address.startsWith(SANDBOX_PREFIX)
      ? sender.address.slice(SANDBOX_PREFIX.length)
      : (sender?.address ?? '');
    const last = account?.templatesSyncedAt ?? null;
    return {
      phone: E164.test(address) ? address : null,
      syncDue:
        account !== null &&
        (last === null || now.getTime() - last.getTime() >= TEMPLATE_MANUAL_SYNC_MS),
    };
  });
  if (!facts) {
    return refusal(
      409,
      'not_configured',
      'no_account',
      'Connect a live WhatsApp number first. Templates belong to its WhatsApp account.',
    );
  }
  // Read what the account already has first, so its names are known before anything is sent.
  if (facts.syncDue) {
    await syncWhatsAppTemplates(db, env, tenant.orgId, {
      fetch: deps.fetch,
      now,
      actorUserId: tenant.userId,
    });
  }

  const results: StarterResult[] = [];
  for (const key of keys) {
    const starter = starterOf(key);
    const name = starter?.name ?? key;
    const draft = starterDraft(key, business, { website, phone: facts.phone });
    if (typeof draft === 'string') {
      results.push({ key, name, outcome: 'failed', message: draft, row: null });
      continue;
    }
    const taken = await withTenant(db, tenant.orgId, (tx) => nameProblems(tx, draft, now));
    if (taken.length > 0) {
      results.push({
        key,
        name,
        outcome: 'skipped',
        message: `You already have a template called ${name} or ${metaNameOf(name)}, so it was left as it is.`,
        row: null,
      });
      continue;
    }
    const written = await submitTemplate(db, env, tenant, draft, { fetch: deps.fetch, now });
    results.push(
      written.kind === 'ok'
        ? { key, name, outcome: 'added', message: null, row: written.row }
        : { key, name, outcome: 'failed', message: written.message, row: null },
    );
  }
  return { kind: 'ok', results };
}

export interface StarterOffer {
  /** True when a WhatsApp number (live or sandbox) is connected. */
  connected: boolean;
  /** True when Meta reviews them (a live number); false in the sandbox. */
  live: boolean;
  /** The name written into the text at first: the WhatsApp display name or the workspace's. */
  business: string;
  starters: {
    key: StarterKey;
    name: string;
    category: 'utility' | 'marketing';
    /** The preview around the business name: `before + business + after`. */
    before: string;
    after: string;
    note: string;
    /** What it needs that the workspace may not have: a live number or a website. */
    needs: 'live' | 'website' | null;
    reachesUs: boolean;
    /** The workspace already has a WhatsApp template by this name. */
    present: boolean;
  }[];
}

/** What the starter offer shows: the wording, what each needs, and which ones the workspace has. */
export async function starterOffer(db: Database, env: Env, orgId: string): Promise<StarterOffer> {
  return withTenant(db, orgId, async (tx) => {
    const sender = await senderFor(tx, env, 'whatsapp');
    const live = (await templateAccountOf(tx, env)) !== null;
    const connected = live || sender?.provider === 'fake';
    const [number] = sender
      ? await tx
          .select({ displayName: phoneNumber.whatsappDisplayName })
          .from(phoneNumber)
          .where(eq(phoneNumber.e164, sender.address))
          .limit(1)
      : [];
    const [org] = await tx
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1);
    const rows = await tx
      .select({ name: messageTemplate.whatsappTemplateName })
      .from(messageTemplate)
      .where(and(eq(messageTemplate.channel, 'whatsapp'), isNull(messageTemplate.archivedAt)));
    const present = new Set(rows.map((row) => row.name));
    return {
      connected,
      live,
      business: (number?.displayName?.trim() || org?.name || '').slice(0, 60),
      starters: STARTERS.map((starter) => ({
        key: starter.key,
        name: starter.name,
        category: starter.category,
        ...starterPreviewParts(starter),
        note: starter.note,
        needs: starter.button === 'call' ? 'live' : starter.button === 'link' ? 'website' : null,
        reachesUs: starter.reachesUs,
        present: present.has(starter.key),
      })),
    };
  });
}
