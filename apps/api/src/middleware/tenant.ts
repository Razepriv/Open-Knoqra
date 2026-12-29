import { bearerToken, scopeForRequest } from '@knoqra/core';
import { createMiddleware } from 'hono/factory';
import { verifyAgentToken } from '../auth/agent-token';
import { mcpResource } from '../auth/mcp-oauth';
import { membershipRole } from '../auth/workspace';
import type { AppEnv } from '../lib/context';
import { fail } from '../lib/envelope';
import { agentLimited, limitedResponse } from '../lib/rate-limit';

/** Where an MCP client finds how to sign in (RFC 9728), named in the 401 it gets. */
export function resourceMetadataUrl(env: AppEnv['Bindings']): string {
  return new URL('/.well-known/oauth-protected-resource/api/mcp', mcpResource(env)).href;
}

/**
 * Resolves the caller's tenant (requires `requestDb` and `requestAuth`).
 *
 * A browser or app request carries a Better Auth session. The active organization is re-checked
 * against `member` on every request, so a removed member loses access immediately even while their
 * session lives on.
 *
 * An AI agent carries an OAuth access token instead (`Authorization: Bearer ...`, see
 * auth/agent-token.ts). It speaks for one person in the one workspace they approved, may only reach
 * the routes its scopes allow (`scopeForRequest`), and the person's membership is re-checked the
 * same way. A request with a bearer header never falls back to a cookie.
 */
export function tenant() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const token = bearerToken(c.req.header('authorization'));
    if (token) {
      const agent = await verifyAgentToken({ auth: c.var.auth, db: c.var.db, env: c.env }, token);
      if (!agent) {
        c.header(
          'WWW-Authenticate',
          `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl(c.env)}"`,
        );
        return fail(c, 401, 'unauthenticated', 'This connection is not valid. Connect again.');
      }
      const needed = scopeForRequest(c.req.method, c.req.path);
      if (!needed || !agent.scopes.includes(needed)) {
        return fail(c, 403, 'forbidden', 'This connection is not allowed to do that.');
      }
      const role = await membershipRole(c.var.db, agent.userId, agent.orgId);
      if (!role) {
        return fail(c, 401, 'unauthenticated', 'This connection is not valid. Connect again.');
      }
      c.set('agent', agent);
      c.set('tenant', { orgId: agent.orgId, userId: agent.userId, role });
      if (await agentLimited(c)) return limitedResponse(c);
      return next();
    }

    const current = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
    if (!current) return fail(c, 401, 'unauthenticated', 'Sign in to continue.');

    const userId = current.user.id;
    const orgId = current.session.activeOrganizationId;
    const role = orgId ? await membershipRole(c.var.db, userId, orgId) : null;
    if (!orgId || !role) {
      return fail(c, 409, 'no_active_org', 'Select an organization you belong to.');
    }

    c.set('session', current);
    c.set('tenant', { orgId, userId, role });
    await next();
  });
}
