import {
  type Database,
  type ProviderCredentialRow,
  providerCredential,
  type Tx,
  withTenant,
} from '@knoqra/db';
import { FakeProvider } from '@knoqra/providers';
import { eq } from 'drizzle-orm';
import {
  browserIdentityOf,
  buildProvider,
  type ConnectorProvider,
  openConnectionSecret,
  realProvidersOn,
} from '../connectors/registry';
import type { Env } from '../env';
import type { Tenant } from './context';
import { fakeProviderEnabled } from './fake-provider';
import { logger } from './logger';

export type VoiceProviderChoice =
  | { kind: ConnectorProvider; connection: ProviderCredentialRow }
  | { kind: 'fake' }
  | { kind: 'none' };

export type VoiceProviderKind = 'fake' | ConnectorProvider;

export interface VoiceToken {
  provider: VoiceProviderKind;
  token: string;
  expiresAt: string;
}

/** The provider failed or refused. Carries no provider message: it may echo request details. */
export class VoiceUpstreamError extends Error {
  constructor() {
    super('The voice provider refused the request.');
    this.name = 'VoiceUpstreamError';
  }
}

type ChoiceEnv = Pick<Env, 'PROVIDER' | 'APP_ENV' | 'FAKE_WEBHOOK_SECRET' | 'KNOQRA_EDITION'>;

/**
 * The workspace's connected provider when real providers are on and it has a connection; the fake
 * provider where this deployment runs it (fake-provider.ts); otherwise none.
 */
export function selectVoiceProvider(
  env: ChoiceEnv,
  connection: ProviderCredentialRow | null,
): VoiceProviderChoice {
  if (realProvidersOn(env) && connection) return { kind: connection.provider, connection };
  if (fakeProviderEnabled(env)) return { kind: 'fake' };
  return { kind: 'none' };
}

/** The workspace's one connection (RLS-scoped `tx`), or null. */
export async function loadConnection(tx: Tx): Promise<ProviderCredentialRow | null> {
  const [connection] = await tx.select().from(providerCredential).limit(1);
  return connection ?? null;
}

/**
 * Whether an edition refuses the workspace's stored connection (RLS-scoped `tx`): the workspace may
 * not use its key itself any more (ApiExtension.connectionRefused). Hang-ups that end a call do not
 * ask: they always may.
 */
export async function connectionRefused(
  tx: Tx,
  env: Pick<Env, 'EXTENSIONS'>,
  connection: ProviderCredentialRow,
): Promise<boolean> {
  for (const extension of env.EXTENSIONS ?? []) {
    if (await extension.connectionRefused?.(tx, env as Env, connection)) return true;
  }
  return false;
}

/**
 * The tenant's connection (RLS-scoped `tx`), then the provider choice for it: none when an edition
 * refuses the connection, so it mints no browser login and authorizes no call.
 */
export async function loadVoiceChoice(
  tx: Tx,
  env: ChoiceEnv & Pick<Env, 'EXTENSIONS'>,
): Promise<VoiceProviderChoice> {
  const connection = await loadConnection(tx);
  if (connection && (await connectionRefused(tx, env, connection))) return { kind: 'none' };
  return selectVoiceProvider(env, connection);
}

/**
 * Whether a browser signing in should ask the provider to ring the workspace's phones too
 * (ApiExtension.ringPhonesBesideDesk). Never throws: a failed read must not cost anyone their phone
 * line, so it answers no and calls ring as if there were no phones.
 */
export async function ringPhonesBesideDesk(
  db: Database,
  env: Env,
  orgId: string,
): Promise<boolean> {
  const asked = (env.EXTENSIONS ?? []).filter((e) => e.ringPhonesBesideDesk);
  if (asked.length === 0) return false;
  try {
    return await withTenant(db, orgId, async (tx) => {
      for (const extension of asked) {
        if (await extension.ringPhonesBesideDesk?.(tx, env, orgId)) return true;
      }
      return false;
    });
  } catch (error) {
    logger.warn('voice.ring_phones_read_failed', { orgId, error });
    return false;
  }
}

/**
 * A workspace on the fake provider gets the development starter credit, only where this deployment
 * runs the fake provider (never on KNOQRA Cloud outside local development and tests).
 */
export function grantsStarterCredit(
  env: Pick<Env, 'APP_ENV' | 'FAKE_WEBHOOK_SECRET' | 'KNOQRA_EDITION'>,
  choice: VoiceProviderChoice,
): boolean {
  return choice.kind === 'fake' && fakeProviderEnabled(env);
}

export async function issueFakeToken(tenant: Tenant, webhookSecret: string): Promise<VoiceToken> {
  const session = await new FakeProvider({ webhookSecret }).createClientSession({
    orgId: tenant.orgId,
    userId: tenant.userId,
  });
  return { provider: 'fake', ...session };
}

/**
 * Opens the stored secret, asks the connected provider for a short-lived browser token and
 * persists a newly created browser identity (a Telnyx telephony credential or a Plivo endpoint).
 * Throws VoiceUpstreamError on any provider failure, SecretEnvelopeError when the secret cannot be
 * opened.
 */
export async function issueVoiceToken(
  db: Database,
  env: Pick<Env, 'API_PUBLIC_ORIGIN'>,
  tenant: Tenant,
  connection: ProviderCredentialRow,
  masterKeyBase64: string,
  fetchImpl?: typeof fetch,
): Promise<VoiceToken> {
  const secret = await openConnectionSecret(connection, masterKeyBase64);
  const built = buildProvider(connection, secret, { env, fetch: fetchImpl });
  let session: { token: string; expiresAt: string };
  try {
    session = await built.provider.createClientSession({
      orgId: tenant.orgId,
      userId: tenant.userId,
    });
  } catch (error) {
    // Name only: never the message, which can carry provider-side detail.
    logger.warn('voice.token.upstream_failed', {
      orgId: tenant.orgId,
      provider: connection.provider,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    throw new VoiceUpstreamError();
  }
  const identity = browserIdentityOf(built);
  if (identity && identity !== connection.telephonyCredentialId) {
    await withTenant(db, tenant.orgId, (tx) =>
      tx
        .update(providerCredential)
        .set({ telephonyCredentialId: identity })
        .where(eq(providerCredential.id, connection.id)),
    );
  }
  return { provider: connection.provider, ...session };
}

/** The Telnyx case of `issueVoiceToken`, kept for callers that only know Telnyx. */
export function issueTelnyxToken(
  db: Database,
  tenant: Tenant,
  connection: ProviderCredentialRow,
  masterKeyBase64: string,
  fetchImpl?: typeof fetch,
): Promise<VoiceToken> {
  return issueVoiceToken(db, {}, tenant, connection, masterKeyBase64, fetchImpl);
}
