// Runs in the `api-db-unreachable` vitest project: /api/health answers 503 there, which is the
// answer the site's status page most needs to read, and the test needs no database.
import { describe, expect, it } from 'vitest';
import { HEALTH_READER_ORIGIN } from '../src/middleware/health-cors';
import { api } from './helpers';

const fromOrigin = (origin: string, init: RequestInit = {}) => ({
  ...init,
  headers: { ...(init.headers as Record<string, string> | undefined), Origin: origin },
});

describe('CORS on GET /api/health', () => {
  it('is the KNOQRA site, and nothing else', () => {
    expect(HEALTH_READER_ORIGIN).toBe('https://knoqra.app');
  });

  it('lets the site read the answer, a 503 included', async () => {
    const r = await api('/api/health', fromOrigin(HEALTH_READER_ORIGIN));
    expect(r.status).toBe(503);
    expect(r.headers.get('access-control-allow-origin')).toBe(HEALTH_READER_ORIGIN);
    expect(r.headers.get('access-control-allow-credentials')).toBeNull();
    expect(r.headers.get('vary')).toMatch(/\bOrigin\b/);
    expect(await r.json()).toEqual({ status: 'degraded', db: 'unreachable' });
  });

  it('allows no other origin', async () => {
    for (const origin of [
      'https://app.knoqra.app',
      'https://www.knoqra.app',
      'http://knoqra.app',
      'https://knoqra.app.example.com',
      'https://example.com',
      'null',
    ]) {
      const r = await api('/api/health', fromOrigin(origin));
      expect(r.headers.get('access-control-allow-origin'), origin).toBeNull();
    }
    const none = await api('/api/health');
    expect(none.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('stays off every other route and method', async () => {
    for (const path of ['/api/health/deep', '/api/openapi.json', '/api/v1/me', '/api/healthz']) {
      const r = await api(path, fromOrigin(HEALTH_READER_ORIGIN));
      expect(r.headers.get('access-control-allow-origin'), path).toBeNull();
    }
    for (const method of ['POST', 'OPTIONS', 'HEAD']) {
      const r = await api('/api/health', fromOrigin(HEALTH_READER_ORIGIN, { method }));
      expect(r.headers.get('access-control-allow-origin'), method).toBeNull();
    }
  });
});
