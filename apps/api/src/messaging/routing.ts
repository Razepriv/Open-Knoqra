import type { MessagingChannel } from '@knoqra/core';
import {
  channelRoute,
  type Database,
  MESSAGE_PROVIDERS,
  type MessageProvider,
  type Tx,
} from '@knoqra/db';
import { and, eq, sql } from 'drizzle-orm';
import { logger } from '../lib/logger';

export interface ResolvedRoute {
  orgId: string;
  connectionId: string;
}

const isProvider = (value: string): value is MessageProvider =>
  (MESSAGE_PROVIDERS as readonly string[]).includes(value);

/**
 * Maps a provider address to its organization. Runs without tenant context: `channel_route` is
 * readable by everyone through the `route_lookup` policy (it holds no secrets).
 */
export async function resolveRoute(
  db: Database,
  provider: string,
  channel: MessagingChannel,
  address: string,
): Promise<ResolvedRoute | null> {
  if (!isProvider(provider)) return null;
  const [row] = await db
    .select({ orgId: channelRoute.organizationId, connectionId: channelRoute.connectionId })
    .from(channelRoute)
    .where(
      and(
        eq(channelRoute.provider, provider),
        eq(channelRoute.channel, channel),
        eq(channelRoute.address, address),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Logged once per Worker isolate: the check is off for the whole deployment, not one event. */
let warnedCheckUnavailable = false;

/**
 * Whether the routed organization still holds the number behind its route: an active synced
 * number that no other workspace's sync listed more recently while this one went a day without
 * (`knoqra_holds_number` in sql/rls.sql). A route outlives its number while the workspace's sync
 * cannot finish (a revoked key) or cannot read WhatsApp, so a delivery on a shared webhook URL,
 * which proves nothing about the workspace, checks this before it is applied. Sandbox addresses
 * are no phone numbers: they always hold.
 *
 * The database answers NULL when it cannot tell: the function's owner (the migrating role) has
 * neither superuser nor BYPASSRLS, so it cannot read other workspaces' numbers (a self-hosted
 * database can be set up that way). The route then holds, as it did before this check: a lost
 * message is worse than the check being off. A warning says so once.
 */
export async function routeHoldsNumber(
  db: Database,
  provider: string,
  orgId: string,
  address: string,
): Promise<boolean> {
  if (provider === 'fake') return true;
  const result = await db.execute<{ holds: boolean | null }>(
    sql`select public.knoqra_holds_number(${orgId}, ${provider}, ${address}) as holds`,
  );
  const holds = result.rows[0]?.holds ?? null;
  if (holds !== null) return holds;
  if (!warnedCheckUnavailable) {
    warnedCheckUnavailable = true;
    logger.warn('messaging.route_check_unavailable', { provider });
  }
  return true;
}

/**
 * Before a workspace writes the route of a number it holds: takes the route over from another
 * workspace that no longer holds the number, deleting that workspace's sender for it
 * (`knoqra_take_over_route` in sql/rls.sql). Inside the claimant's tenant transaction. Returns
 * false while another workspace still holds the number, or when the database cannot tell (see
 * routeHoldsNumber); the route then stays theirs, as before.
 */
export async function takeOverRoute(
  tx: Tx,
  orgId: string,
  provider: MessageProvider,
  channel: MessagingChannel,
  address: string,
): Promise<boolean> {
  const result = await tx.execute<{ free: boolean }>(
    sql`select public.knoqra_take_over_route(${orgId}, ${provider}, ${channel}, ${address}) as free`,
  );
  return result.rows[0]?.free === true;
}

/**
 * Drops this workspace's route of a number it no longer holds, unless it is its sender's own
 * number (that route goes with the sender). Routes are append-only for the app role, so this goes
 * through `knoqra_drop_released_route` (sql/rls.sql), inside the workspace's tenant transaction.
 * Nothing is dropped while the workspace holds the number or the database cannot tell.
 */
export async function dropReleasedRoute(
  tx: Tx,
  orgId: string,
  provider: MessageProvider,
  channel: MessagingChannel,
  address: string,
): Promise<boolean> {
  const result = await tx.execute<{ dropped: boolean }>(
    sql`select public.knoqra_drop_released_route(${orgId}, ${provider}, ${channel}, ${address}) as dropped`,
  );
  return result.rows[0]?.dropped === true;
}
