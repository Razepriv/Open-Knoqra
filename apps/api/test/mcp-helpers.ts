import { createHash, randomBytes } from 'node:crypto';
import { expect } from 'vitest';
import { api, BASE } from './helpers';

/** An AI agent for tests: it registers itself, a signed-in person approves it, it gets a token. */

export const RESOURCE = `${BASE}/api/mcp`;
export const REDIRECT = 'http://127.0.0.1:9911/callback';
export type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };

export const SCOPES = [
  'contacts:read',
  'contacts:write',
  'tasks:read',
  'tasks:write',
  'calls:read',
  'queue:read',
  'dialer:write',
];

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export async function registerClient(scope = SCOPES.join(' ')): Promise<string> {
  const r = await api('/api/auth/oauth2/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test Agent',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope,
    }),
  });
  const body = (await r.json()) as { client_id?: string };
  if (r.status !== 200 && r.status !== 201)
    throw new Error(`register ${r.status} ${JSON.stringify(body)}`);
  if (!body.client_id) throw new Error('no client id');
  return body.client_id;
}

/** Runs the authorization code flow as `cookie` and returns the token response. */
export async function connect(cookie: string, clientId: string, scope = SCOPES.join(' ')) {
  const { verifier, challenge } = pkce();
  const authorize = new URL('/api/auth/oauth2/authorize', BASE);
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope,
    state: 'xyz',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  }).toString();
  const asked = await api(authorize.pathname + authorize.search, {
    headers: { cookie },
    redirect: 'manual',
  });
  expect(asked.status, await asked.clone().text()).toBe(302);
  const consentUrl = new URL(asked.headers.get('location') ?? '', BASE);
  expect(consentUrl.pathname, consentUrl.href).toBe('/oauth/consent');

  const consent = await api('/api/auth/oauth2/consent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: BASE },
    body: JSON.stringify({
      accept: true,
      scope,
      oauth_query: consentUrl.search.slice(1),
    }),
  });
  const done = (await consent.json()) as { url?: string; redirect?: boolean };
  expect(consent.status, JSON.stringify(done)).toBe(200);
  const code = new URL(done.url ?? '').searchParams.get('code');
  expect(code).toBeTruthy();

  const token = await api('/api/auth/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code ?? '',
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }).toString(),
  });
  const tokens = (await token.json()) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
  };
  expect(token.status, JSON.stringify(tokens)).toBe(200);
  expect(tokens.access_token).toBeTruthy();
  return tokens as { access_token: string; refresh_token?: string; scope?: string };
}

export function bearer(token: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
  };
}

// The tests read JSON-RPC replies loosely: the shapes under test are asserted, not typed.
// biome-ignore lint/suspicious/noExplicitAny: loose JSON reads in a test
export type Loose = any;

let rpcId = 0;
export async function rpc(token: string, method: string, params?: unknown) {
  rpcId += 1;
  const r = await api('/api/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, Loose> };
}

export async function tool(token: string, name: string, args: unknown) {
  const { body } = await rpc(token, 'tools/call', { name, arguments: args });
  const text = body.result?.content?.[0]?.text as string | undefined;
  let data: Loose;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  return { isError: body.result?.isError as boolean | undefined, data, body };
}
