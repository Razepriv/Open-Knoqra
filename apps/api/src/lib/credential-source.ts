import type { ProviderCredentialRow, Tx } from '@knoqra/db';
import type { Env } from '../env';

/**
 * Whose provider account a workspace's stored connection is on: its `own`, or one an edition
 * provisioned on an account it shares between workspaces (`managed`, see
 * `ApiExtension.credentialSource`). A managed connection's key, balance and account details are
 * the edition's: the routes that would show them to the workspace (setup, usage balance,
 * connectors, voice) leave them out.
 */
export type CredentialSource = 'own' | 'managed';

/**
 * The source of `connection` (RLS-scoped `tx` of its workspace), or null when there is none. Any
 * extension that answers `managed` decides; with none, every connection is the workspace's own.
 */
export async function credentialSourceOf(
  tx: Tx,
  env: Pick<Env, 'EXTENSIONS'>,
  connection: ProviderCredentialRow | null | undefined,
): Promise<CredentialSource | null> {
  if (!connection) return null;
  for (const extension of env.EXTENSIONS ?? []) {
    if (!extension.credentialSource) continue;
    if ((await extension.credentialSource(tx, env as Env, connection)) === 'managed') {
      return 'managed';
    }
  }
  return 'own';
}

/** Whether the workspace's stored connection is a managed one (see credentialSourceOf). */
export async function isManagedConnection(
  tx: Tx,
  env: Pick<Env, 'EXTENSIONS'>,
  connection: ProviderCredentialRow | null | undefined,
): Promise<boolean> {
  return (await credentialSourceOf(tx, env, connection)) === 'managed';
}
