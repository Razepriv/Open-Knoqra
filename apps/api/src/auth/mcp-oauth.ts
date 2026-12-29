import { oauthProvider } from '@better-auth/oauth-provider';
import { AGENT_SCOPES, DEFAULT_AGENT_SCOPES } from '@knoqra/core';
import { APIError } from 'better-auth/api';
import { jwt } from 'better-auth/plugins';
import type { Env } from '../env';

/**
 * Sign in from an AI agent. KNOQRA is the OAuth authorization server and its MCP endpoint
 * (`/api/mcp`) is the resource: Claude Code, ChatGPT, Codex and other MCP clients register
 * themselves (RFC 7591), send the person to the Desk to sign in and approve, and then hold a
 * short-lived token for one workspace. No key is ever pasted anywhere.
 *
 * The token is a signed JWT whose audience is the MCP resource and whose `org` claim is the
 * workspace the person had open when they approved. What it may do is limited by its scopes
 * (`scopeForRequest` in @knoqra/core): default-deny, never the wallet, numbers, connectors or
 * account, and never placing a call.
 */

/** The path (under the API origin) of the MCP endpoint. */
export const MCP_PATH = '/api/mcp';

/** The OAuth `resource` the tokens are issued for: the MCP endpoint's absolute URL. */
export function mcpResource(env: Pick<Env, 'BETTER_AUTH_URL'>): string {
  return new URL(MCP_PATH, env.BETTER_AUTH_URL).href;
}

/** Desk page the OAuth flow sends a signed-out person to: it signs them in, then resumes the flow. */
export const CONNECT_PAGE_PATH = '/oauth/connect';

/** Desk page that asks the person to approve (apps/web/src/routes/oauth-consent.tsx). */
export const CONSENT_PAGE_PATH = '/oauth/consent';

/** Scopes a client may ask for: ours, plus the refresh token. */
export const MCP_OAUTH_SCOPES: string[] = [...AGENT_SCOPES, 'offline_access'];

/** How long an access token lives; clients renew with the refresh token. */
const ACCESS_TOKEN_SECONDS = 60 * 60;
/** A refresh token (and so one approval) lasts this long without use. */
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;

/** The JWT claim that names the workspace the person approved. */
export const ORG_CLAIM = 'org';

export function mcpOAuthPlugins(env: Env) {
  return [
    // Signs the access tokens. The `/token` route (which would mint a JWT for a browser session)
    // is disabled in createAuth, so only the OAuth token endpoint makes one.
    jwt({ disableSettingJwtHeader: true }),
    oauthProvider({
      loginPage: CONNECT_PAGE_PATH,
      consentPage: CONSENT_PAGE_PATH,
      scopes: MCP_OAUTH_SCOPES,
      resources: [mcpResource(env)],
      // Clients register themselves, so none is linked to the resource ahead of time. There is one
      // resource (the MCP endpoint), and what a token may do is set by its scopes and the approval.
      enforcePerClientResources: false,
      accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
      refreshTokenExpiresIn: REFRESH_TOKEN_SECONDS,
      // MCP clients register themselves. Registration grants nothing: a person still has to sign
      // in and approve each client, and the route is rate limited (lib/rate-limit.ts).
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultScopes: [...DEFAULT_AGENT_SCOPES],
      clientRegistrationAllowedScopes: MCP_OAUTH_SCOPES,
      clientRegistrationRequirePKCE: true,
      // Desktop agents (Claude Code, Codex) listen on http://127.0.0.1:<port>: those register as
      // native apps, which may use a loopback address. Web clients still need https.
      clientRegistrationDefaultApplicationType: 'infer',
      // Consent is kept per workspace: approving in one workspace does not open another.
      postLogin: {
        page: CONSENT_PAGE_PATH,
        shouldRedirect: () => false,
        consentReferenceId: ({ session }) => {
          const orgId = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
          if (!orgId) {
            throw new APIError('BAD_REQUEST', {
              message: 'Open a workspace in KNOQRA, then connect again.',
            });
          }
          return orgId;
        },
      },
      customAccessTokenClaims: ({ referenceId }) =>
        referenceId ? { [ORG_CLAIM]: referenceId } : {},
    }),
  ];
}
