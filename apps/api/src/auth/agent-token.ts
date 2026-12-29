import { type AgentScope, isAgentScope } from '@knoqra/core';
import { type Database, oauthClient, oauthConsent } from '@knoqra/db';
import { and, eq } from 'drizzle-orm';
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from 'jose';
import type { Env } from '../env';
import type { Auth } from './auth';
import { mcpResource, ORG_CLAIM } from './mcp-oauth';

/** Who an agent's access token speaks for. */
export interface AgentIdentity {
  userId: string;
  orgId: string;
  clientId: string;
  scopes: readonly AgentScope[];
}

/** How long the signing keys are kept before they are read again (they change rarely). */
const JWKS_TTL_MS = 5 * 60_000;

let cached: { at: number; set: JSONWebKeySet } | null = null;

async function signingKeys(auth: Auth, force: boolean): Promise<JSONWebKeySet> {
  if (!force && cached && Date.now() - cached.at < JWKS_TTL_MS) return cached.set;
  // In process: the Worker never calls its own address.
  const set = (await auth.api.getJwks()) as JSONWebKeySet;
  cached = { at: Date.now(), set };
  return set;
}

/** Test hook: forget the cached keys. */
export function resetAgentKeyCache(): void {
  cached = null;
}

/** The issuer Better Auth puts on its tokens: its base URL (with or without the auth base path). */
function issuersOf(env: Pick<Env, 'BETTER_AUTH_URL'>): string[] {
  const origin = new URL(env.BETTER_AUTH_URL).origin;
  return [origin, `${origin}/api/auth`];
}

/**
 * Checks an access token: a signature from our keys, our issuer, the MCP resource as its
 * audience, the OAuth access token type, a client (`azp`) and a workspace claim, and not expired.
 * A browser session's own JWT has none of the last three, so it never passes. Then it checks the
 * person still has the approval on record and the client was not switched off, so revoking an
 * approval cuts an agent off at once, not when its token expires. The approval must be older than
 * the token, so approving the same app again does not revive a token from before. Null when
 * anything is wrong.
 *
 * Whether the person still belongs to the workspace is checked by the caller (tenant()), as for
 * a session.
 */
export async function verifyAgentToken(
  deps: { auth: Auth; db: Database; env: Pick<Env, 'BETTER_AUTH_URL'> },
  token: string,
): Promise<AgentIdentity | null> {
  const { auth, db, env } = deps;
  let verified: Awaited<ReturnType<typeof jwtVerify>> | null = null;
  for (const force of [false, true]) {
    try {
      const keys = createLocalJWKSet(await signingKeys(auth, force));
      verified = await jwtVerify(token, keys, {
        issuer: issuersOf(env),
        audience: mcpResource(env),
        typ: 'at+jwt',
        requiredClaims: ['sub', 'azp', ORG_CLAIM, 'exp', 'iat'],
      });
      break;
    } catch (error) {
      // An unknown key id means the keys were rotated: read them once more. Anything else is final.
      const code = (error as { code?: string }).code;
      if (force || code !== 'ERR_JWKS_NO_MATCHING_KEY') return null;
    }
  }
  if (!verified) return null;

  const { payload } = verified;
  const userId = payload.sub;
  const clientId = typeof payload.azp === 'string' ? payload.azp : null;
  const orgId = typeof payload[ORG_CLAIM] === 'string' ? (payload[ORG_CLAIM] as string) : null;
  if (!userId || !clientId || !orgId) return null;
  const scopeClaim = typeof payload.scope === 'string' ? payload.scope : '';
  const scopes = scopeClaim.split(' ').filter(isAgentScope);

  const [consent] = await db
    .select({ createdAt: oauthConsent.createdAt })
    .from(oauthConsent)
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(
      and(
        eq(oauthConsent.userId, userId),
        eq(oauthConsent.clientId, clientId),
        eq(oauthConsent.referenceId, orgId),
        eq(oauthClient.disabled, false),
      ),
    )
    .limit(1);
  // A token's time is in whole seconds, so the approval's is compared in them too.
  if (!consent || (payload.iat ?? 0) < Math.floor(consent.createdAt.getTime() / 1000)) return null;

  return { userId, orgId, clientId, scopes };
}
