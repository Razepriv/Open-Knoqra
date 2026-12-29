import { describe, expect, it } from 'vitest';
import {
  AGENT_SCOPE_LABELS,
  AGENT_SCOPES,
  bearerToken,
  DEFAULT_AGENT_SCOPES,
  isAgentScope,
  scopeForRequest,
} from './agent-scopes';

describe('scopeForRequest', () => {
  it('maps the CRM routes to their scope', () => {
    expect(scopeForRequest('GET', '/api/v1/contacts')).toBe('contacts:read');
    expect(scopeForRequest('post', '/api/v1/contacts/import')).toBe('contacts:write');
    expect(scopeForRequest('PATCH', '/api/v1/contacts/ct_1')).toBe('contacts:write');
    expect(scopeForRequest('GET', '/api/v1/queue')).toBe('queue:read');
    expect(scopeForRequest('POST', '/api/v1/dial-sessions/ds_1/items')).toBe('dialer:write');
    expect(scopeForRequest('GET', '/api/v1/contacts/')).toBe('contacts:read');
  });

  it('refuses everything that is not listed', () => {
    for (const [method, path] of [
      ['POST', '/api/v1/calls'],
      ['POST', '/api/v1/calls/cl_1/answer'],
      ['GET', '/api/v1/wallet'],
      ['PUT', '/api/v1/voice/connection'],
      ['POST', '/api/v1/numbers/purchase'],
      ['DELETE', '/api/v1/me'],
      ['GET', '/api/v1/contacts/ct_1/extra/deep'],
      ['DELETE', '/api/v1/tasks/tk_1'],
      ['POST', '/api/v1/conversations/cv_1/messages'],
    ] as const) {
      expect(scopeForRequest(method, path), `${method} ${path}`).toBeNull();
    }
  });

  it('never lets an agent place a call', () => {
    expect(scopeForRequest('POST', '/api/v1/calls')).toBeNull();
  });
});

describe('what the approval page says', () => {
  it('names the history that comes with contacts, and leaves message text to its own scope', () => {
    expect(AGENT_SCOPE_LABELS['contacts:read']).toMatch(/notes, calls/);
    expect(AGENT_SCOPE_LABELS['contacts:read']).toMatch(/not what was said/);
    expect(AGENT_SCOPE_LABELS['conversations:read']).toMatch(/messages/);
    expect(DEFAULT_AGENT_SCOPES).not.toContain('conversations:read');
  });
});

describe('bearerToken and isAgentScope', () => {
  it('reads a bearer header', () => {
    expect(bearerToken('Bearer abc.def')).toBe('abc.def');
    expect(bearerToken('bearer  abc')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken(null)).toBeNull();
  });
  it('knows its scopes', () => {
    expect(AGENT_SCOPES.every(isAgentScope)).toBe(true);
    expect(isAgentScope('wallet:write')).toBe(false);
  });
});
