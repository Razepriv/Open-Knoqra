import { describe, expect, it } from 'vitest';
import {
  approvedScope,
  authorizeUrl,
  clientDisplayName,
  parseApprovalRequest,
} from './oauth-connect';

describe('parseApprovalRequest', () => {
  it('reads the client and the scopes KNOQRA offers, in its own order', () => {
    const request = parseApprovalRequest(
      '?client_id=abc&sig=1&scope=tasks%3Aread%20nonsense%20contacts%3Aread%20offline_access',
    );
    expect(request).toEqual({
      clientId: 'abc',
      scopes: ['contacts:read', 'tasks:read'],
      stayConnected: true,
    });
  });

  it('is not a request without a signed query or a known scope', () => {
    expect(parseApprovalRequest('?client_id=abc&scope=contacts%3Aread')).toBeNull();
    expect(parseApprovalRequest('?client_id=abc&sig=1&scope=wallet')).toBeNull();
    expect(parseApprovalRequest('')).toBeNull();
  });

  it('approves only what the page showed', () => {
    const request = parseApprovalRequest('?client_id=a&sig=1&scope=contacts%3Aread%20wallet');
    expect(request && approvedScope(request)).toBe('contacts:read');
  });
});

describe('clientDisplayName', () => {
  it('shows an outside name as plain, short text', () => {
    expect(clientDisplayName('  Claude\nCode\u0007 ')).toBe('Claude Code');
    expect(clientDisplayName('x'.repeat(100))).toHaveLength(60);
    expect(clientDisplayName(42)).toBe('An app');
    expect(clientDisplayName('   ')).toBe('An app');
  });
});

describe('authorizeUrl', () => {
  it('resumes the flow with the same signed query', () => {
    expect(authorizeUrl('?client_id=a&sig=1')).toBe('/api/auth/oauth2/authorize?client_id=a&sig=1');
  });
});
