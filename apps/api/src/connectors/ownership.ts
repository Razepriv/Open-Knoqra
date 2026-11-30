import { ProviderApiError, TelnyxProvider } from '@knoqra/providers';
import type { Env } from '../env';
import type { ErrorCode } from '../lib/envelope';
import { logger } from '../lib/logger';
import { type ConnectorProvider, realProvidersOn } from './registry';

/**
 * Whether a connection about to be saved is the key's own, asked of the provider with that key.
 *
 * The call guard trusts a workspace's stored Telnyx connection id: an outgoing call on that
 * connection that carries one of the workspace's client states is authorized for it and billed to
 * it (events/call-guard.ts). A typed id is not proof of anything, and a connection id is no
 * secret: workspaces on a shared account all see the same one. So a Telnyx connection is saved
 * only when Telnyx shows the submitted key that connection on its own account. A connection that
 * another workspace uses can then be named only by a holder of that account's key, never by
 * typing its id.
 *
 * Checked only where real providers run: elsewhere the stored key places no Telnyx call (calls go
 * through the fake provider). Plivo is not asked: its calls reach a workspace only through its
 * own URL, signed with its own auth token.
 */
export type ConnectionCheck = 'owned' | 'not_owned' | 'key_refused' | 'unavailable';

export interface ConnectionToCheck {
  provider: ConnectorProvider;
  secret: string;
  connectionId: string;
}

export async function checkConnectionOwnership(
  env: Pick<Env, 'PROVIDER'>,
  input: ConnectionToCheck,
  opts: { fetch?: typeof fetch; orgId?: string } = {},
): Promise<ConnectionCheck> {
  if (input.provider !== 'telnyx' || !realProvidersOn(env)) return 'owned';
  const telnyx = new TelnyxProvider({
    apiKey: input.secret,
    connectionId: input.connectionId,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  try {
    return (await telnyx.ownsCredentialConnection(input.connectionId)) ? 'owned' : 'not_owned';
  } catch (error) {
    const status = error instanceof ProviderApiError ? error.status : null;
    // Status and code only: never the message, which can carry provider-side detail.
    logger.warn('connectors.ownership_check_failed', {
      orgId: opts.orgId,
      status,
      code: error instanceof ProviderApiError ? error.code : null,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    if (status === 401) return 'key_refused';
    // Telnyx shows a key nothing it may not read, and refuses an id that names no connection.
    if (status === 400 || status === 403 || status === 404 || status === 422) return 'not_owned';
    return 'unavailable';
  }
}

export type ConnectionRefusal = Exclude<ConnectionCheck, 'owned'>;

/** What a refused save answers, and the reason its audit row records. */
export const CONNECTION_REFUSALS = {
  not_owned: {
    status: 422,
    code: 'validation_error',
    reason: 'connection_not_owned',
    message: "connectionId: This connection isn't on the Telnyx account of this API key.",
  },
  key_refused: {
    status: 422,
    code: 'provider_auth',
    reason: 'provider_auth',
    message: 'Telnyx did not accept this API key.',
  },
  unavailable: {
    status: 502,
    code: 'provider_unavailable',
    reason: 'provider_unavailable',
    message: 'Telnyx could not be reached to check this connection. Try again in a minute.',
  },
} as const satisfies Record<
  ConnectionRefusal,
  { status: 422 | 502; code: ErrorCode; reason: string; message: string }
>;
