import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { providerBalanceSnapshot } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { type ApiExtension, withExtensions } from '../src/extensions';
import { BASE, get, saveTelnyxCredential, signUp, uniqueEmail, withAdminDb } from './helpers';

/*
 * A connection an edition provisioned on an account it shares between workspaces
 * (`ApiExtension.credentialSource` answers `managed`): the routes that would show the workspace that
 * account's key, connection or balance leave them out, while the core's own answers stay as they are.
 */

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };
type Org = { cookie: string; orgId: string };

const KEY = 'KEY0SHAREDACCOUNT1234567890wxyz';
const LAST4 = KEY.slice(-4);
const BALANCE = 987_654_321;

/** An edition that manages the connection of the workspaces it lists. */
function managing(orgIds: Set<string>): ApiExtension {
  return {
    name: 'managing',
    credentialSource: async (_tx, _env, connection) =>
      orgIds.has(connection.organizationId) ? 'managed' : 'own',
  };
}

async function newOrg(label: string): Promise<Org> {
  const cookie = await signUp(uniqueEmail(label));
  const body = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
  }>;
  const orgId = body.data?.organization.id;
  if (!orgId) throw new Error('no active organization');
  return { cookie, orgId };
}

/** A workspace with a stored Telnyx connection and a provider balance snapshot of 987.65. */
async function connectedOrg(label: string): Promise<Org> {
  const org = await newOrg(label);
  await saveTelnyxCredential(org.orgId, null, KEY);
  await withAdminDb((db) =>
    db.insert(providerBalanceSnapshot).values({
      organizationId: org.orgId,
      provider: 'telnyx',
      status: 'ok',
      balanceMicros: BALANCE,
      currency: 'USD',
    }),
  );
  return org;
}

/** The provider's number list is down, whoever's account it is. */
const numbersDown: ApiExtension = {
  name: 'numbers-down',
  providerAccess: async (_tx, _env, _orgId, access) =>
    access.kind === 'none'
      ? access
      : {
          ...access,
          numbers: {
            listNumbers: async () => {
              throw new Error('down');
            },
          },
        },
};

function client(extensions: readonly ApiExtension[]) {
  const app = createApp(extensions);
  const bindings = withExtensions(env as unknown as Env, extensions);
  return async <T>(org: Org, path: string, method = 'GET') => {
    const ctx = createExecutionContext();
    const response = await app.fetch(
      new Request(`${BASE}${path}`, {
        method,
        headers: { cookie: org.cookie, origin: BASE, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      }),
      bindings,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const text = await response.text();
    return { status: response.status, text, data: (JSON.parse(text) as Envelope<T>).data as T };
  };
}

type Setup = { credentialSource: string | null; steps: { id: string; done: boolean }[] };
type Balance = { provider: unknown; spend: { outcome: string; reason: string } };
type Connectors = { connection: { last4: string } | null; managed: boolean; providers: unknown[] };
type VoiceStatus = { connected: boolean; last4: string | null };
type VoiceConnection = {
  apiKeyLast4: string | null;
  connectionId: string | null;
  callerIdE164: string | null;
} | null;

const snapshotCount = (orgId: string) =>
  withAdminDb(
    async (db) =>
      (
        await db
          .select({ id: providerBalanceSnapshot.id })
          .from(providerBalanceSnapshot)
          .where(eq(providerBalanceSnapshot.organizationId, orgId))
      ).length,
  );

describe('a connection the edition manages', () => {
  it('is reported by setup, which still counts the connect step done', async () => {
    const org = await connectedOrg('cs-setup');
    const managed = client([managing(new Set([org.orgId]))]);
    const setup = await managed<Setup>(org, '/api/v1/setup');
    expect(setup.status).toBe(200);
    expect(setup.data.credentialSource).toBe('managed');
    expect(setup.data.steps.find((s) => s.id === 'connect')?.done).toBe(true);

    const own = await client([])<Setup>(org, '/api/v1/setup');
    expect(own.data.credentialSource).toBe('own');
    const none = await client([])<Setup>(await newOrg('cs-setup-none'), '/api/v1/setup');
    expect(none.data.credentialSource).toBeNull();
  });

  it('shows no provider balance, and a refresh polls nothing', async () => {
    const org = await connectedOrg('cs-balance');
    const managed = client([managing(new Set([org.orgId]))]);
    const balance = await managed<Balance>(org, '/api/v1/usage/balance');
    expect(balance.status).toBe(200);
    expect(balance.data.provider).toBeNull();
    expect(balance.data.spend).toEqual({ outcome: 'ok', reason: 'ok' });
    expect(balance.text).not.toContain(String(BALANCE));

    const before = await snapshotCount(org.orgId);
    const refreshed = await managed<Balance>(org, '/api/v1/usage/balance/refresh', 'POST');
    expect(refreshed.status).toBe(200);
    expect(refreshed.data.provider).toBeNull();
    expect(await snapshotCount(org.orgId)).toBe(before);

    // The same workspace on its own account sees its balance.
    const own = await client([])<Balance>(org, '/api/v1/usage/balance');
    expect(own.data.provider).toMatchObject({ status: 'ok', balanceMicros: BALANCE });
  });

  it('is not listed as the workspace connector, and its key never shows', async () => {
    const org = await connectedOrg('cs-connectors');
    const managed = client([managing(new Set([org.orgId]))]);
    const connectors = await managed<Connectors>(org, '/api/v1/connectors');
    expect(connectors.status).toBe(200);
    expect(connectors.data.managed).toBe(true);
    expect(connectors.data.connection).toBeNull();
    expect(connectors.data.providers.length).toBeGreaterThan(0);
    expect(connectors.text).not.toContain(LAST4);

    const own = await client([])<Connectors>(org, '/api/v1/connectors');
    expect(own.data.managed).toBe(false);
    expect(own.data.connection?.last4).toBe(LAST4);
  });

  it('keeps the voice routes connected without the key or connection id', async () => {
    const org = await connectedOrg('cs-voice');
    const managed = client([managing(new Set([org.orgId]))]);
    const status = await managed<VoiceStatus>(org, '/api/v1/voice/status');
    expect(status.data).toMatchObject({ connected: true, last4: null });
    const connection = await managed<VoiceConnection>(org, '/api/v1/voice/connection');
    expect(connection.data).toMatchObject({ apiKeyLast4: null, connectionId: null });
    expect(connection.text).not.toContain(LAST4);

    const own = await client([])<VoiceConnection>(org, '/api/v1/voice/connection');
    expect(own.data).toMatchObject({ apiKeyLast4: LAST4, connectionId: '1234567890' });
    const ownStatus = await client([])<VoiceStatus>(org, '/api/v1/voice/status');
    expect(ownStatus.data.last4).toBe(LAST4);
  });

  it('names no carrier when the number sync fails', async () => {
    const org = await connectedOrg('cs-sync');
    const managed = client([managing(new Set([org.orgId])), numbersDown]);
    const failed = await managed<null>(org, '/api/v1/numbers/sync', 'POST');
    expect(failed.status).toBe(502);
    expect(failed.text).toContain('The phone provider did not answer.');
    expect(failed.text).not.toContain('Telnyx');

    const own = await client([numbersDown])<null>(org, '/api/v1/numbers/sync', 'POST');
    expect(own.status).toBe(502);
    expect(own.text).toContain('did not answer.');
  });
});
