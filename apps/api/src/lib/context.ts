import type { Database } from '@knoqra/db';
import type { AgentIdentity } from '../auth/agent-token';
import type { Auth, AuthSession } from '../auth/auth';
import type { Env } from '../env';

export interface Tenant {
  orgId: string;
  userId: string;
  role: string;
}

export interface AppVariables {
  requestId: string;
  db: Database;
  auth: Auth;
  /** Set for a browser or app request; not set for an agent's. */
  session: AuthSession;
  /** Set only for an AI agent's request (an OAuth access token), never with a session. */
  agent?: AgentIdentity;
  tenant: Tenant;
}

/** Hono generics shared by the app, middleware and routes. */
export interface AppEnv {
  Bindings: Env;
  Variables: AppVariables;
}
