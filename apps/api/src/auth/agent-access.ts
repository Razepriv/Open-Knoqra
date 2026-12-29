import {
  type Database,
  oauthAccessToken,
  oauthConsent,
  oauthRefreshToken,
  type Tx,
} from '@knoqra/db';
import { and, eq, notExists, sql } from 'drizzle-orm';

/**
 * Takes back every AI agent's access for a person, in one workspace or (without `orgId`) in all of
 * them: the approvals, and the refresh and access tokens issued on them. The approval goes first:
 * `verifyAgentToken` looks for it on every request, so signed access tokens stop with it. An agent
 * gets back in only when the person approves it again.
 */
export async function revokeAgentAccess(
  db: Database | Tx,
  userId: string,
  orgId?: string,
): Promise<void> {
  for (const table of [oauthConsent, oauthAccessToken, oauthRefreshToken]) {
    await db
      .delete(table)
      .where(
        and(
          eq(table.userId, userId),
          orgId === undefined ? undefined : eq(table.referenceId, orgId),
        ),
      );
  }
}

/**
 * Deletes the tokens a person's agents hold with no approval behind them any more. Run when an
 * approval is removed: its refresh token would otherwise work again if they approved the same app
 * later.
 */
export async function dropUnapprovedTokens(db: Database, userId: string): Promise<void> {
  for (const table of [oauthAccessToken, oauthRefreshToken]) {
    const approval = db
      .select({ one: sql`1` })
      .from(oauthConsent)
      .where(
        and(
          eq(oauthConsent.userId, table.userId),
          eq(oauthConsent.clientId, table.clientId),
          sql`${oauthConsent.referenceId} is not distinct from ${table.referenceId}`,
        ),
      );
    await db.delete(table).where(and(eq(table.userId, userId), notExists(approval)));
  }
}
