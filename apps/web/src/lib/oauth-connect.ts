import { AGENT_SCOPE_LABELS, AGENT_SCOPES, type AgentScope } from '@knoqra/core';

/**
 * Connecting an AI agent (Claude Code, ChatGPT, Codex, any MCP client) to a workspace. The API is
 * the OAuth server (apps/api/src/auth/mcp-oauth.ts); these helpers read what the approval page
 * needs from the address the API sent the browser to.
 */

export const OAUTH_CONNECT_PATH = '/oauth/connect';
export const OAUTH_CONSENT_PATH = '/oauth/consent';

/** Where the API resumes the flow, with the same signed query it gave the Desk. */
export function authorizeUrl(search: string): string {
  return `/api/auth/oauth2/authorize${search}`;
}

export interface ApprovalRequest {
  clientId: string;
  /** What the agent asked for that KNOQRA offers, in the order KNOQRA lists them. */
  scopes: AgentScope[];
  /** The agent asked to stay connected without signing in again. */
  stayConnected: boolean;
}

/** Reads the approval request from the page's query string, or null when it is not one. */
export function parseApprovalRequest(search: string): ApprovalRequest | null {
  const params = new URLSearchParams(search);
  const clientId = params.get('client_id');
  if (!clientId || !params.get('sig')) return null;
  const asked = new Set((params.get('scope') ?? '').split(' ').filter(Boolean));
  const scopes = AGENT_SCOPES.filter((s) => asked.has(s));
  if (scopes.length === 0) return null;
  return { clientId, scopes, stayConnected: asked.has('offline_access') };
}

export function scopeLabel(scope: AgentScope): string {
  return AGENT_SCOPE_LABELS[scope];
}

/** The scope string the approval sends back: only what is shown on the page. */
export function approvedScope(request: ApprovalRequest): string {
  return [...request.scopes, ...(request.stayConnected ? ['offline_access'] : [])].join(' ');
}

/**
 * An agent's name is whatever it called itself when it registered: show it as plain text and cap
 * it, never as a link or an image.
 */
export function clientDisplayName(name: unknown): string {
  if (typeof name !== 'string') return 'An app';
  let plain = '';
  for (const char of name) {
    const code = char.charCodeAt(0);
    plain += code <= 0x1f || code === 0x7f ? ' ' : char;
  }
  const clean = plain.replace(/\s+/g, ' ').trim();
  if (!clean) return 'An app';
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
}

export interface ConnectedApp {
  /** The approval's id (what removing it deletes). */
  id: string;
  name: string;
  createdAt: string;
}

/** The apps this person approved, each with the name it gave when it registered. */
export async function loadConnectedApps(): Promise<ConnectedApp[]> {
  const response = await fetch('/api/auth/oauth2/get-consents', { credentials: 'same-origin' });
  if (!response.ok) throw new Error('consents');
  const rows = (await response.json()) as { id: string; clientId: string; createdAt: string }[];
  return Promise.all(
    rows.map(async (row) => {
      let name = 'An app';
      try {
        const client = await fetch(
          `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(row.clientId)}`,
          { credentials: 'same-origin' },
        );
        if (client.ok)
          name = clientDisplayName(
            ((await client.json()) as { client_name?: unknown }).client_name,
          );
      } catch {
        // Keep the generic name; the app can still be removed.
      }
      return { id: row.id, name, createdAt: row.createdAt };
    }),
  );
}

export async function revokeConnectedApp(id: string): Promise<void> {
  const response = await fetch('/api/auth/oauth2/delete-consent', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  if (!response.ok) throw new Error('delete');
}
