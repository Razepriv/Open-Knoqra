import { oauthProviderAuthServerMetadata } from '@better-auth/oauth-provider';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { bearerToken, DEFAULT_AGENT_SCOPES } from '@knoqra/core';
import { bodyLimit } from 'hono/body-limit';
import { verifyAgentToken } from '../auth/agent-token';
import { MCP_OAUTH_SCOPES, MCP_PATH, mcpResource } from '../auth/mcp-oauth';
import { requestAuth } from '../lib/auth-context';
import type { AppEnv } from '../lib/context';
import { requestDb } from '../lib/db';
import { agentLimited, limitedResponse } from '../lib/rate-limit';
import { resourceMetadataUrl } from '../middleware/tenant';
import { handleRpc, type JsonRpcRequest, type JsonRpcResponse, RPC } from './server';
import type { ApiCall, ApiResult } from './tools';

/** A tool call that imports thousands of rows is large; everything else is tiny. */
const MAX_BODY_BYTES = 6 * 1024 * 1024;

const WELL_KNOWN_RESOURCE = '/.well-known/oauth-protected-resource';
const WELL_KNOWN_AUTH_SERVER = '/.well-known/oauth-authorization-server';

const json = (body: unknown, status: number, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

/**
 * The MCP endpoint (`POST /api/mcp`) and the discovery documents an MCP client reads to find where
 * to sign in (RFC 9728 and RFC 8414). Mounted by createApp before the session chain: the endpoint
 * checks its own bearer token, then calls the ordinary `/api/v1` routes through the same app with
 * that token, so every route's checks apply (auth/agent-token.ts, middleware/tenant.ts).
 */
export function mountMcp(app: OpenAPIHono<AppEnv>): void {
  // What the endpoint is and where its tokens come from.
  const resourceDocument = async (c: { env: AppEnv['Bindings']; var: AppEnv['Variables'] }) => {
    const metadata = (await (
      await oauthProviderAuthServerMetadata(c.var.auth)(
        new Request(new URL(WELL_KNOWN_AUTH_SERVER, c.env.BETTER_AUTH_URL)),
      )
    ).json()) as { issuer?: string };
    return {
      resource: mcpResource(c.env),
      authorization_servers: [metadata.issuer ?? new URL('/api/auth', c.env.BETTER_AUTH_URL).href],
      bearer_methods_supported: ['header'],
      scopes_supported: MCP_OAUTH_SCOPES,
      resource_name: 'KNOQRA',
    };
  };

  for (const path of [WELL_KNOWN_RESOURCE, `${WELL_KNOWN_RESOURCE}${MCP_PATH}`]) {
    app.use(path, requestDb, requestAuth);
    app.get(path, async (c) =>
      c.json(await resourceDocument(c as never), 200, { 'cache-control': 'public, max-age=300' }),
    );
  }

  // The authorization server's own metadata, at the path clients derive from its issuer.
  // `/api/auth/.well-known/openid-configuration` is the last place the MCP spec has a client look;
  // it reaches the API through the /api/* route even where /.well-known is not forwarded.
  for (const path of [
    WELL_KNOWN_AUTH_SERVER,
    `${WELL_KNOWN_AUTH_SERVER}/api/auth`,
    '/api/auth/.well-known/openid-configuration',
  ]) {
    app.use(path, requestDb, requestAuth);
    app.get(path, (c) => oauthProviderAuthServerMetadata(c.var.auth)(c.req.raw));
  }

  app.use(
    MCP_PATH,
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: 'too_large' }, 413) }),
  );
  app.use(MCP_PATH, requestDb, requestAuth);
  // This server never opens a stream of its own: a client that tries gets told so.
  app.get(MCP_PATH, (c) => c.body(null, 405, { Allow: 'POST' }));
  app.delete(MCP_PATH, (c) => c.body(null, 405, { Allow: 'POST' }));

  app.post(MCP_PATH, async (c) => {
    const token = bearerToken(c.req.header('authorization'));
    const challenge = (error?: string) => ({
      'WWW-Authenticate': `Bearer ${error ? `error="${error}", ` : ''}resource_metadata="${resourceMetadataUrl(c.env)}"`,
    });
    if (!token) {
      return json(
        { error: 'unauthenticated', message: 'Sign in to KNOQRA to connect.' },
        401,
        challenge(),
      );
    }
    const agent = await verifyAgentToken({ auth: c.var.auth, db: c.var.db, env: c.env }, token);
    if (!agent) {
      return json(
        { error: 'unauthenticated', message: 'Connect again.' },
        401,
        challenge('invalid_token'),
      );
    }

    c.set('agent', agent);
    if (await agentLimited(c)) return limitedResponse(c);

    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return json(
        { jsonrpc: '2.0', id: null, error: { code: RPC.parse, message: 'Invalid JSON.' } },
        400,
      );
    }

    const callApi = async (call: ApiCall): Promise<ApiResult> => {
      const url = new URL(call.path, c.req.url);
      const headers = new Headers({ authorization: `Bearer ${token}` });
      for (const name of ['cf-connecting-ip', 'user-agent']) {
        const value = c.req.header(name);
        if (value) headers.set(name, value);
      }
      if (call.body !== undefined) headers.set('content-type', 'application/json');
      const response = await app.fetch(
        new Request(url, {
          method: call.method,
          headers,
          body: call.body === undefined ? undefined : JSON.stringify(call.body),
        }),
        c.env,
        c.executionCtx,
      );
      const envelope = (await response.json().catch(() => null)) as {
        data?: unknown;
        error?: { code: string; message: string } | null;
      } | null;
      return {
        ok: response.ok,
        status: response.status,
        data: envelope?.data ?? null,
        error: envelope?.error ?? null,
      };
    };

    const ctx = { scopes: agent.scopes, callApi };
    const messages = Array.isArray(payload) ? payload : [payload];
    if (messages.length === 0 || messages.length > 20) {
      return json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: RPC.invalid, message: 'Send 1 to 20 messages.' },
        },
        400,
      );
    }
    const answers: JsonRpcResponse[] = [];
    for (const message of messages) {
      if (typeof message !== 'object' || message === null) {
        answers.push({
          jsonrpc: '2.0',
          id: null,
          error: { code: RPC.invalid, message: 'Not a request.' },
        });
        continue;
      }
      const answer = await handleRpc(message as JsonRpcRequest, ctx);
      if (answer) answers.push(answer);
    }
    if (answers.length === 0) return c.body(null, 202);
    return json(Array.isArray(payload) ? answers : answers[0], 200);
  });
}

export { DEFAULT_AGENT_SCOPES };
