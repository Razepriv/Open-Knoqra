import { dialSession, dialSessionItem, type Tx } from '@knoqra/db';
import { and, eq, inArray } from 'drizzle-orm';

export const DIAL_ITEM_ID_PATTERN = /^di_[0-9a-f]{32}$/;

/**
 * Records on a power dialer item the call placed for it, in the transaction that creates the call.
 * False when the item is not the one in progress in the caller's own running list, or is another
 * contact's: the call is then refused. Dialing the same item again (the first try failed) replaces
 * the call. Runs in the tenant's transaction, so another workspace's item is never found.
 */
export async function bindCallToDialItem(
  tx: Tx,
  item: { id: string; contactId: string | undefined; userId: string },
  callId: string,
): Promise<boolean> {
  if (item.contactId === undefined) return false;
  const bound = await tx
    .update(dialSessionItem)
    .set({ callId })
    .where(
      and(
        eq(dialSessionItem.id, item.id),
        eq(dialSessionItem.contactId, item.contactId),
        eq(dialSessionItem.status, 'calling'),
        inArray(
          dialSessionItem.sessionId,
          tx
            .select({ id: dialSession.id })
            .from(dialSession)
            .where(
              and(eq(dialSession.ownerUserId, item.userId), eq(dialSession.status, 'running')),
            ),
        ),
      ),
    )
    .returning({ id: dialSessionItem.id });
  return bound.length === 1;
}
