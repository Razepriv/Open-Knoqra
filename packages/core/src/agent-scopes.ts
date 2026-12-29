/**
 * What an AI agent (an MCP client such as Claude Code, ChatGPT or Codex) may do once a person has
 * signed in and approved it (apps/api/src/auth/mcp-oauth.ts). The approval is a set of scopes on
 * the access token, for one workspace.
 *
 * Scopes are default-deny: a token may only reach the routes `scopeForRequest` maps to a scope it
 * holds. Nothing here lets an agent read or change the wallet, connectors, numbers or account, or
 * place a call: dialing stays in a person's Desk (dial sessions).
 */

export const AGENT_SCOPES = [
  'contacts:read',
  'contacts:write',
  'tasks:read',
  'tasks:write',
  'calls:read',
  'queue:read',
  'dialer:write',
  'conversations:read',
] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

/** What a client gets when it asks for nothing in particular: the CRM, never message threads. */
export const DEFAULT_AGENT_SCOPES: readonly AgentScope[] = [
  'contacts:read',
  'contacts:write',
  'tasks:read',
  'tasks:write',
  'calls:read',
  'queue:read',
  'dialer:write',
];

/**
 * The words the consent page shows next to each scope. Each must say all the scope gives: a
 * contact's history is part of `contacts:read`, with message text only under `conversations:read`
 * (apps/api/src/routes/contact-timeline.ts).
 */
export const AGENT_SCOPE_LABELS: Record<AgentScope, string> = {
  'contacts:read':
    'See your contacts and their history: notes, calls, and when you messaged but not what was said',
  'contacts:write': 'Add and edit contacts, including list imports',
  'tasks:read': 'See your tasks',
  'tasks:write': 'Create and complete tasks',
  'calls:read': 'See call history and outcomes',
  'queue:read': 'See who to call next and your call lists',
  'dialer:write': 'Prepare power dialer sessions for you to run (it never dials)',
  'conversations:read': 'Read what you and your contacts wrote in messages',
};

export function isAgentScope(value: unknown): value is AgentScope {
  return typeof value === 'string' && (AGENT_SCOPES as readonly string[]).includes(value);
}

/** The token in an `Authorization: Bearer ...` header, or null when there is none of that shape. */
export function bearerToken(header: string | null | undefined): string | null {
  if (!header) return null;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] ?? null;
}

interface ScopeRule {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** `:id` matches one path segment. */
  pattern: string;
  scope: AgentScope;
}

/**
 * The only routes an agent token can reach. Anything not listed is refused (403), including every
 * route added later, until it is listed here on purpose.
 */
const RULES: readonly ScopeRule[] = [
  { method: 'GET', pattern: '/api/v1/contacts', scope: 'contacts:read' },
  { method: 'GET', pattern: '/api/v1/contacts/:id', scope: 'contacts:read' },
  { method: 'GET', pattern: '/api/v1/contacts/:id/timeline', scope: 'contacts:read' },
  { method: 'POST', pattern: '/api/v1/contacts', scope: 'contacts:write' },
  { method: 'POST', pattern: '/api/v1/contacts/import', scope: 'contacts:write' },
  { method: 'PATCH', pattern: '/api/v1/contacts/:id', scope: 'contacts:write' },
  { method: 'POST', pattern: '/api/v1/contacts/:id/archive', scope: 'contacts:write' },
  { method: 'POST', pattern: '/api/v1/contacts/:id/restore', scope: 'contacts:write' },
  { method: 'POST', pattern: '/api/v1/contacts/:id/notes', scope: 'contacts:write' },
  { method: 'GET', pattern: '/api/v1/tasks', scope: 'tasks:read' },
  { method: 'POST', pattern: '/api/v1/tasks', scope: 'tasks:write' },
  { method: 'PATCH', pattern: '/api/v1/tasks/:id', scope: 'tasks:write' },
  { method: 'GET', pattern: '/api/v1/calls', scope: 'calls:read' },
  { method: 'GET', pattern: '/api/v1/calls/:id', scope: 'calls:read' },
  { method: 'GET', pattern: '/api/v1/conversations', scope: 'conversations:read' },
  { method: 'GET', pattern: '/api/v1/conversations/:id/items', scope: 'conversations:read' },
  { method: 'GET', pattern: '/api/v1/queue', scope: 'queue:read' },
  { method: 'GET', pattern: '/api/v1/dial-sessions', scope: 'queue:read' },
  { method: 'GET', pattern: '/api/v1/dial-sessions/:id', scope: 'queue:read' },
  { method: 'POST', pattern: '/api/v1/dial-sessions', scope: 'dialer:write' },
  { method: 'POST', pattern: '/api/v1/dial-sessions/:id/items', scope: 'dialer:write' },
  { method: 'POST', pattern: '/api/v1/dial-sessions/:id/cancel', scope: 'dialer:write' },
];

function matches(pattern: string, path: string): boolean {
  const want = pattern.split('/');
  const have = path.split('/');
  return want.length === have.length && want.every((part, i) => part === ':id' || part === have[i]);
}

/** The scope a token needs for this request, or null when no token may make it. */
export function scopeForRequest(method: string, path: string): AgentScope | null {
  const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  const verb = method.toUpperCase();
  return RULES.find((r) => r.method === verb && matches(r.pattern, normalized))?.scope ?? null;
}
