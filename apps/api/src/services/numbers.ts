import {
  type PhoneNumberRow,
  phoneNumber,
  providerCredential,
  providerNumberRoute,
  type Tx,
} from '@knoqra/db';
import type { NumbersProvider, ProviderNumber } from '@knoqra/providers';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { claimNumber, dropRoutes, NumberConflictError } from '../connectors/store';
import type { Tenant } from '../lib/context';
import { logger } from '../lib/logger';
import { refreshTelnyxSenders } from '../messaging/senders';

export type AssignedUse = PhoneNumberRow['assignedUse'];
export type NumberProviderKind = PhoneNumberRow['provider'];

/** Serializes number writes for one organization until the transaction ends. */
export async function lockNumbers(tx: Tx, orgId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`numbers:${orgId}`}, 0))`);
}

export interface SyncResult {
  added: number;
  updated: number;
  deactivated: number;
}

const CALLS_USES: readonly AssignedUse[] = ['calls', 'calls_and_messages'];
export const usesCalls = (use: AssignedUse): boolean => CALLS_USES.includes(use);

/**
 * The columns a listed number sets. WhatsApp's columns are left alone when the provider could not
 * read its WhatsApp facts this time (`whatsappSynced: false`, an outage).
 */
function columnsOf(n: ProviderNumber, now: Date) {
  const whatsapp =
    n.whatsappSynced === false
      ? {}
      : {
          whatsapp: n.capabilities.whatsapp,
          whatsappStatus: n.whatsapp,
          whatsappDisplayName: n.whatsappDetail?.displayName ?? null,
          whatsappQualityRating: n.whatsappDetail?.qualityRating ?? null,
          whatsappWabaId: n.whatsappDetail?.wabaId ?? null,
        };
  return {
    e164: n.e164,
    status: n.status,
    voice: n.capabilities.voice,
    sms: n.capabilities.sms,
    mms: n.capabilities.mms,
    tenDlcStatus: n.tenDlc,
    ...whatsapp,
    lastSyncedAt: now,
  };
}

/** Columns for a number new to the table: WhatsApp unknown means none yet. */
function insertColumnsOf(n: ProviderNumber, now: Date) {
  return {
    whatsapp: false,
    whatsappStatus: 'none' as const,
    ...columnsOf(n, now),
  };
}

/**
 * Reads the provider's numbers and upserts them on (org, provider, provider_number_id). A number
 * the provider no longer lists becomes `inactive` and `unassigned`; it is never deleted.
 *
 * `listedAt` is when the provider's list was read. Callers read it outside the transaction, so
 * another sync (a purchase's, say) may have committed a newer list since: a row that sync saw
 * (`lastSyncedAt` after `listedAt`) is not judged by this older list, so a stale list never takes
 * away a number just bought, its inbound route or its caller id.
 *
 * `receiveOnlySms`: the workspace may never register for US texting, so its SMS sender is made
 * receive-only from its numbers (refreshTelnyxSenders). Callers pass
 * `(await smsRegistrationRefusal(tx, env)) !== null`.
 */
export async function syncNumbers(
  tx: Tx,
  orgId: string,
  provider: NumberProviderKind,
  numbers: NumbersProvider,
  now: Date,
  opts: { listedAt?: Date; receiveOnlySms?: boolean } = {},
): Promise<SyncResult> {
  await lockNumbers(tx, orgId);
  const listedAt = opts.listedAt ?? new Date();
  const listed = await numbers.listNumbers();
  const existing = await tx.select().from(phoneNumber);
  const byProviderId = new Map(
    existing.filter((r) => r.provider === provider).map((r) => [r.providerNumberId, r]),
  );
  const byE164 = new Map(existing.map((r) => [r.e164, r]));
  const seen = new Set<string>();
  const result: SyncResult = { added: 0, updated: 0, deactivated: 0 };

  for (const n of listed) {
    const current = byProviderId.get(n.providerNumberId) ?? byE164.get(n.e164);
    if (current) {
      seen.add(current.id);
      // A newer list already wrote this row: an older one never overwrites it (it would bring back
      // a number released since, or an old status).
      if (current.lastSyncedAt !== null && current.lastSyncedAt > listedAt) continue;
      await tx
        .update(phoneNumber)
        .set({ ...columnsOf(n, now), provider, providerNumberId: n.providerNumberId })
        .where(eq(phoneNumber.id, current.id));
      result.updated += 1;
    } else {
      const [created] = await tx
        .insert(phoneNumber)
        .values({
          organizationId: orgId,
          provider,
          providerNumberId: n.providerNumberId,
          ...insertColumnsOf(n, now),
        })
        .returning({ id: phoneNumber.id });
      if (created) seen.add(created.id);
      result.added += 1;
    }
  }

  // Rows this list may judge: this provider's, and not seen by a newer list than this one.
  const judged = existing.filter(
    (r) => r.provider === provider && !(r.lastSyncedAt !== null && r.lastSyncedAt > listedAt),
  );
  const gone = judged.filter((r) => !seen.has(r.id) && r.status !== 'inactive');
  if (gone.length > 0) {
    await tx
      .update(phoneNumber)
      .set({ status: 'inactive', assignedUse: 'unassigned', lastSyncedAt: now })
      .where(
        inArray(
          phoneNumber.id,
          gone.map((r) => r.id),
        ),
      );
    result.deactivated = gone.length;
  }
  // Every number the provider no longer lists has left the workspace, now or at an earlier sync:
  // its inbound route and its use as the caller id go with it, so a workspace that gets the number
  // next receives its calls. A number still listed keeps them, whatever its status.
  await dropRoutes(
    tx,
    orgId,
    provider,
    judged.filter((r) => !seen.has(r.id)).map((r) => r.e164),
  );
  await restoreRoutes(tx, orgId, provider, listed, byProviderId, byE164);
  // Live senders follow the synced numbers (ruling AQ); a fake sync has no telnyx numbers.
  if (provider === 'telnyx') {
    await refreshTelnyxSenders(tx, {
      orgId,
      whatsappSynced: listed.every((n) => n.whatsappSynced !== false),
      receiveOnlySms: opts.receiveOnlySms === true,
    });
  }
  return result;
}

/**
 * Gives back the inbound route of every active number the workspace uses (any use but
 * `unassigned`) that has none: the sync just proved the workspace holds it. Before the routes
 * fix, claiming one number deleted the workspace's other routes, so a number could be in use
 * with no route and its calls parked. A route another workspace holds is left alone.
 */
async function restoreRoutes(
  tx: Tx,
  orgId: string,
  provider: NumberProviderKind,
  listed: readonly ProviderNumber[],
  byProviderId: ReadonlyMap<string, PhoneNumberRow>,
  byE164: ReadonlyMap<string, PhoneNumberRow>,
): Promise<void> {
  if (provider === 'fake') return;
  const inUse = listed
    .filter((n) => n.status === 'active')
    .filter((n) => {
      const row = byProviderId.get(n.providerNumberId) ?? byE164.get(n.e164);
      return row !== undefined && row.assignedUse !== 'unassigned';
    })
    .map((n) => n.e164);
  if (inUse.length === 0) return;
  // The route table has no RLS: the insert names this organization, and never replaces a route.
  const restored = await tx
    .insert(providerNumberRoute)
    .values(inUse.map((e164) => ({ provider, e164, organizationId: orgId })))
    .onConflictDoNothing()
    .returning({ e164: providerNumberRoute.e164 });
  if (restored.length > 0) {
    // A count only: never the numbers.
    logger.info('numbers.routes_restored', { orgId, provider, count: restored.length });
  }
}

export type AssignResult =
  | { kind: 'ok'; row: PhoneNumberRow }
  | { kind: 'not_found' }
  | { kind: 'invalid_state' };

/**
 * Sets how a number is used. A calls use is exclusive: any other number holding one loses it, but
 * keeps its inbound route (its calls still reach the workspace). A provider number given a calls
 * use becomes the caller id and claims its inbound route; the claim throws NumberConflictError
 * (rolling the transaction back) when another workspace owns it. A messages use claims the route
 * too when no other workspace holds it, so every number the workspace uses receives its calls.
 */
export async function assignNumber(
  tx: Tx,
  tenant: Pick<Tenant, 'orgId'>,
  id: string,
  use: AssignedUse,
): Promise<AssignResult> {
  await lockNumbers(tx, tenant.orgId);
  const [row] = await tx.select().from(phoneNumber).where(eq(phoneNumber.id, id)).limit(1);
  if (!row) return { kind: 'not_found' };
  if (row.status !== 'active') return { kind: 'invalid_state' };

  if (usesCalls(use)) {
    await tx
      .update(phoneNumber)
      .set({ assignedUse: 'unassigned' })
      .where(and(eq(phoneNumber.assignedUse, 'calls'), ne(phoneNumber.id, id)));
    await tx
      .update(phoneNumber)
      .set({ assignedUse: 'messages' })
      .where(and(eq(phoneNumber.assignedUse, 'calls_and_messages'), ne(phoneNumber.id, id)));
    if (row.provider !== 'fake') {
      await claimNumber(tx, tenant.orgId, row.e164, row.provider);
      await tx
        .update(providerCredential)
        .set({ callerIdE164: row.e164 })
        .where(eq(providerCredential.provider, row.provider));
    }
  } else if (use === 'messages' && row.provider !== 'fake') {
    try {
      await claimNumber(tx, tenant.orgId, row.e164, row.provider);
    } catch (error) {
      // Another workspace takes this number's calls: the messages use does not need them.
      if (!(error instanceof NumberConflictError)) throw error;
    }
  }
  const [updated] = await tx
    .update(phoneNumber)
    .set({ assignedUse: use })
    .where(eq(phoneNumber.id, id))
    .returning();
  if (!updated) return { kind: 'not_found' };
  return { kind: 'ok', row: updated };
}
