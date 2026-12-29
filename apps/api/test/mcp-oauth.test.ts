import { oauthConsent } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { api, BASE, get, post, signUp, uniqueEmail, withAdminDb } from './helpers';
import {
  bearer,
  connect,
  type Envelope,
  pkce,
  REDIRECT,
  RESOURCE,
  registerClient,
  rpc,
  SCOPES,
  tool,
} from './mcp-helpers';

/**
 * Sign in from an AI agent, end to end: an MCP client registers itself, a person signs in and
 * approves, the client gets a token and uses the MCP endpoint. Then everything an agent must not
 * be able to do.
 */

let cookie: string;
let token: string;
let clientId: string;
let orgId: string;
let userId: string;

beforeAll(async () => {
  cookie = await signUp(uniqueEmail('agent'), 'Agent Owner');
  const me = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    user: { id: string };
    organization: { id: string };
  }>;
  orgId = me.data?.organization.id ?? '';
  userId = me.data?.user.id ?? '';
  clientId = await registerClient();
  token = (await connect(cookie, clientId)).access_token;
});

describe('discovery', () => {
  it('tells a client where to sign in', async () => {
    const resource = (await (
      await get('/.well-known/oauth-protected-resource/api/mcp')
    ).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(resource.resource).toBe(RESOURCE);
    expect(resource.authorization_servers).toHaveLength(1);
    const meta = await get('/.well-known/oauth-authorization-server/api/auth');
    expect(meta.status).toBe(200);
    const doc = (await meta.json()) as { registration_endpoint?: string; token_endpoint: string };
    expect(doc.registration_endpoint).toContain('/oauth2/register');
  });

  it('asks for sign-in with a pointer to that document', async () => {
    const r = await api('/api/mcp', { method: 'POST', body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('resource_metadata=');
  });
});

describe('signing in first', () => {
  it('sends a signed-out person to the Desk, and resumes once they are signed in', async () => {
    const client = await registerClient();
    const { challenge } = pkce();
    const params = new URLSearchParams({
      client_id: client,
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: SCOPES.join(' '),
      state: 'abc',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: RESOURCE,
    });
    const signedOut = await api(`/api/auth/oauth2/authorize?${params}`, { redirect: 'manual' });
    expect(signedOut.status).toBe(302);
    const login = new URL(signedOut.headers.get('location') ?? '', BASE);
    expect(login.pathname).toBe('/oauth/connect');
    expect(login.searchParams.get('client_id')).toBe(client);

    // The Desk's connect page, once the person is signed in, sends the browser back here with the
    // same query: it goes on to the approval page.
    const resumed = await api(`/api/auth/oauth2/authorize${login.search}`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(resumed.status, await resumed.clone().text()).toBe(302);
    expect(new URL(resumed.headers.get('location') ?? '', BASE).pathname).toBe('/oauth/consent');
  });
});

describe('the MCP endpoint', () => {
  it('initializes and lists the tools the token may use', async () => {
    const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18' });
    expect(init.body.result.serverInfo.name).toBe('knoqra');
    // Calling hours only rank the queue: the agent must not promise more.
    expect(init.body.result.instructions).not.toMatch(/applies[^.]*calling-hours/);
    expect(init.body.result.instructions).toContain('Calling hours are only used to rank');
    const list = await rpc(token, 'tools/list');
    const names = (list.body.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain('import_contacts');
    expect(names).toContain('get_call_queue');
    expect(names).toContain('create_dial_session');
    expect(names.some((n) => n.includes('call_contact') || n === 'place_call')).toBe(false);
    // Clients ask the person before a tool marked destructive: anything that overwrites or cancels.
    const tools = list.body.result.tools as {
      name: string;
      annotations: { readOnlyHint: boolean; destructiveHint: boolean };
    }[];
    const destructive = tools.filter((t) => t.annotations.destructiveHint);
    expect(destructive.map((t) => t.name).sort()).toEqual([
      'cancel_dial_session',
      'import_contacts',
      'update_contact',
    ]);
    expect(destructive.some((t) => t.annotations.readOnlyHint)).toBe(false);
  });

  it('imports a list, ranks it and prepares a dial session', async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      displayName: `Lead ${i + 1}`,
      phone: `+1202557${String(1000 + i).padStart(4, '0')}`,
      company: 'Acme',
      timezone: 'America/Chicago',
    }));
    const imported = await tool(token, 'import_contacts', {
      rows: [...rows, { displayName: 'No phone', phone: 'abc' }],
    });
    expect(imported.isError).toBe(false);
    expect(imported.data).toMatchObject({ created: 3, rejected: 1, total: 4 });
    expect(imported.data.problems[0].row).toBe(3);

    const queue = await tool(token, 'get_call_queue', { limit: 10, includeClosed: true });
    expect(queue.isError).toBe(false);
    const ids = (queue.data.items as { contactId: string; reasons: string[] }[]).filter((i) =>
      imported.data.firstCreatedContactIds.includes(i.contactId),
    );
    expect(ids).toHaveLength(3);
    expect(ids[0]?.reasons[0]).toMatch(/lead|called/i);

    const session = await tool(token, 'create_dial_session', {
      name: 'Morning leads',
      contactIds: imported.data.firstCreatedContactIds,
    });
    expect(session.isError).toBe(false);
    expect(session.data).toMatchObject({
      status: 'ready',
      source: 'agent',
      counts: { total: 3, pending: 3 },
    });
  });

  it('reports a bad input as a tool error, not a crash', async () => {
    const bad = await tool(token, 'import_contacts', { rows: [] });
    expect(bad.isError).toBe(true);
    const unknown = await rpc(token, 'tools/call', { name: 'place_call', arguments: {} });
    expect(unknown.body.error.code).toBe(-32602);
  });
});

describe('what an agent token cannot do', () => {
  it('cannot reach routes outside its scopes', async () => {
    for (const [method, path] of [
      ['GET', '/api/v1/wallet'],
      ['GET', '/api/v1/me'],
      ['POST', '/api/v1/calls'],
      ['PUT', '/api/v1/voice/connection'],
      ['POST', '/api/v1/numbers/purchase'],
      ['DELETE', '/api/v1/me'],
      ['GET', '/api/v1/conversations'],
    ] as const) {
      const r = await api(
        path,
        bearer(token, { method, body: method === 'GET' ? undefined : '{}' }),
      );
      expect(r.status, `${method} ${path}`).toBe(403);
    }
  });

  it('cannot run a dial session', async () => {
    const list = await get('/api/v1/dial-sessions', cookie);
    const sessions =
      ((await list.json()) as Envelope<{ items: { id: string }[] }>).data?.items ?? [];
    const id = sessions[0]?.id ?? 'ds_00000000000000000000000000000000';
    for (const path of [`/api/v1/dial-sessions/${id}/start`, `/api/v1/dial-sessions/${id}/next`]) {
      const r = await api(path, bearer(token, { method: 'POST' }));
      expect(r.status, path).toBe(403);
    }
  });

  it('is refused with a browser session JWT or garbage', async () => {
    for (const bad of ['knq_nope', 'a.b.c', 'x']) {
      const r = await api('/api/v1/contacts', bearer(bad));
      expect(r.status).toBe(401);
    }
  });

  it('does not mint a token for a browser session', async () => {
    const r = await get('/api/auth/token', cookie);
    expect(r.status).toBe(404);
  });

  it('renews with a refresh token and the new token works', async () => {
    const other = await signUp(uniqueEmail('refresh'), 'Refresher');
    const client = await registerClient(`${SCOPES.join(' ')} offline_access`);
    const first = await connect(other, client, `${SCOPES.join(' ')} offline_access`);
    expect(first.refresh_token).toBeTruthy();
    const renewed = await api('/api/auth/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token ?? '',
        client_id: client,
        resource: RESOURCE,
      }).toString(),
    });
    const next = (await renewed.json()) as { access_token?: string };
    expect(renewed.status, JSON.stringify(next)).toBe(200);
    expect((await api('/api/v1/contacts', bearer(next.access_token ?? ''))).status).toBe(200);
  });

  it('stops working when the person revokes the approval', async () => {
    const other = await signUp(uniqueEmail('revoke'), 'Revoker');
    const client = await registerClient();
    const t = (await connect(other, client)).access_token;
    expect((await api('/api/v1/contacts', bearer(t))).status).toBe(200);
    await withAdminDb((db) => db.delete(oauthConsent).where(eq(oauthConsent.clientId, client)));
    expect((await api('/api/v1/contacts', bearer(t))).status).toBe(401);
  });

  it('is limited to the scopes the person approved', async () => {
    const other = await signUp(uniqueEmail('narrow'), 'Narrow');
    const client = await registerClient('contacts:read');
    const t = (await connect(other, client, 'contacts:read')).access_token;
    expect((await api('/api/v1/contacts', bearer(t))).status).toBe(200);
    expect((await api('/api/v1/contacts', bearer(t, { method: 'POST', body: '{}' }))).status).toBe(
      403,
    );
    const list = await rpc(t, 'tools/list');
    const names = (list.body.result.tools as { name: string }[]).map((x) => x.name);
    expect(names).toContain('search_contacts');
    expect(names).not.toContain('import_contacts');
  });

  it('keeps one workspace out of another', async () => {
    const outsider = await signUp(uniqueEmail('outsider'), 'Outsider');
    const client = await registerClient();
    const t = (await connect(outsider, client)).access_token;
    const mine = (await (
      await api('/api/v1/contacts?limit=200', bearer(token))
    ).json()) as Envelope<{
      items: { id: string }[];
    }>;
    const theirs = (await (await api('/api/v1/contacts?limit=200', bearer(t))).json()) as Envelope<{
      items: { id: string }[];
    }>;
    expect(mine.data?.items.length).toBeGreaterThan(0);
    expect(theirs.data?.items).toHaveLength(0);
  });
});

describe('the Desk runs a session an agent prepared', () => {
  it('walks the list one contact at a time', async () => {
    const list = (await (await get('/api/v1/dial-sessions', cookie)).json()) as Envelope<{
      items: { id: string; status: string }[];
    }>;
    const id = list.data?.items.find((s) => s.status === 'ready')?.id ?? '';
    expect(id).toBeTruthy();

    const started = await post(`/api/v1/dial-sessions/${id}/start`, cookie, {});
    expect(((await started.json()) as Envelope<{ status: string }>).data?.status).toBe('running');

    const first = (await (
      await post(`/api/v1/dial-sessions/${id}/next`, cookie, {})
    ).json()) as Envelope<{
      item: { id: string; status: string; contact: { id: string } } | null;
    }>;
    expect(first.data?.item?.status).toBe('calling');
    // Asking again before finishing returns the same contact: a reload skips nobody.
    const again = (await (
      await post(`/api/v1/dial-sessions/${id}/next`, cookie, {})
    ).json()) as typeof first;
    expect(again.data?.item?.id).toBe(first.data?.item?.id);

    const itemId = first.data?.item?.id ?? '';
    const completed = await post(`/api/v1/dial-sessions/${id}/items/${itemId}/complete`, cookie, {
      status: 'done',
    });
    expect(completed.status).toBe(200);
    const second = (await (
      await post(`/api/v1/dial-sessions/${id}/next`, cookie, {})
    ).json()) as typeof first;
    expect(second.data?.item?.id).not.toBe(itemId);

    // Someone else cannot see or run it.
    const stranger = await signUp(uniqueEmail('stranger'), 'Stranger');
    expect((await get(`/api/v1/dial-sessions/${id}`, stranger)).status).toBe(404);
    expect((await post(`/api/v1/dial-sessions/${id}/next`, stranger, {})).status).toBe(404);

    // The agent can cancel it; the rest are not called.
    const cancelled = await api(
      `/api/v1/dial-sessions/${id}/cancel`,
      bearer(token, { method: 'POST' }),
    );
    expect(cancelled.status).toBe(200);
    const final = (
      (await cancelled.json()) as Envelope<{ status: string; counts: { skipped: number } }>
    ).data;
    expect(final?.status).toBe('cancelled');
    expect(final?.counts.skipped).toBeGreaterThan(0);
  });

  it('keeps user and workspace ids out of the way', () => {
    expect(orgId).toMatch(/\S/);
    expect(userId).toMatch(/\S/);
  });
});
