import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Rule = { path: string; lines: string[] };

function parseHeaders(text: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    if (/^\s/.test(raw)) rules.at(-1)?.lines.push(raw.trim());
    else rules.push({ path: raw.trim(), lines: [] });
  }
  return rules;
}

const rules = parseHeaders(readFileSync(new URL('../public/_headers', import.meta.url), 'utf8'));
const rule = (path: string) => rules.find((r) => r.path === path);

describe('public/_headers', () => {
  it('caches hashed assets immutably and detaches the inherited Cache-Control', () => {
    const assets = rule('/assets/*');
    expect(assets?.lines).toContain('! Cache-Control');
    expect(assets?.lines).toContain('Cache-Control: public, max-age=31536000, immutable');
    expect(assets?.lines.indexOf('! Cache-Control')).toBeLessThan(
      assets?.lines.indexOf('Cache-Control: public, max-age=31536000, immutable') ?? -1,
    );
  });

  it('makes everything else revalidate', () => {
    expect(rule('/*')?.lines).toContain('Cache-Control: no-cache');
    expect(rule('/*')?.lines.filter((l) => l.startsWith('Cache-Control'))).toHaveLength(1);
  });

  it('has no rule for /api', () => {
    expect(rules.some((r) => r.path.includes('/api'))).toBe(false);
  });
});

/** The value of one header on the catch-all rule, which every Desk page and asset gets. */
function header(name: string): string | undefined {
  const prefix = `${name.toLowerCase()}:`;
  const line = rule('/*')?.lines.find((l) => l.toLowerCase().startsWith(prefix));
  return line?.slice(prefix.length).trim();
}

/** A policy as directive name to sources. */
function directives(policy: string | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of (policy ?? '').split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) map.set(name, sources);
  }
  return map;
}

describe('public/_headers security headers', () => {
  it('sends HSTS, nosniff and no framing on every page', () => {
    // The same HSTS value as the marketing site and the API (apps/api/src/middleware).
    expect(header('Strict-Transport-Security')).toBe('max-age=31536000');
    expect(header('X-Content-Type-Options')).toBe('nosniff');
    expect(header('X-Frame-Options')).toBe('DENY');
  });

  it('keeps the referrer policy of the meta tag in index.html', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const meta = /<meta name="referrer" content="([^"]+)"/.exec(html)?.[1];
    expect(meta).toBe('no-referrer');
    expect(header('Referrer-Policy')).toBe(meta);
  });

  it('allows the microphone and the camera on this origin, and turns off what the Desk never uses', () => {
    const policy = header('Permissions-Policy') ?? '';
    const features = new Map(policy.split(',').map((f) => f.trim().split('=') as [string, string]));
    expect(features.get('microphone')).toBe('(self)');
    expect(features.get('camera')).toBe('(self)');
    expect(features.get('geolocation')).toBe('()');
    // A payment window opened from the Desk must keep the browser default.
    expect(features.has('payment')).toBe(false);
  });

  it('enforces the full policy: scripts by hash, calls, media and workers', () => {
    const full = directives(header('Content-Security-Policy'));
    expect(full.get('default-src')).toEqual(["'self'"]);
    const scripts = full.get('script-src') ?? [];
    expect(scripts.slice(0, 2)).toEqual(["'self'", 'INLINE_SCRIPT_HASHES']);
    expect(scripts.filter((s) => s.startsWith("'unsafe-"))).toEqual([]);
    expect(full.get('connect-src')).toEqual(
      expect.arrayContaining(["'self'", 'wss://rtc.telnyx.com', 'https://rtc.telnyx.com']),
    );
    expect(full.get('media-src')).toEqual(expect.arrayContaining(["'self'", 'blob:', 'data:']));
    expect(full.get('img-src')).toEqual(expect.arrayContaining(["'self'", 'blob:', 'data:']));
    expect(full.get('worker-src')).toEqual(expect.arrayContaining(["'self'"]));
    expect(full.get('frame-src')).toEqual(["'none'"]);
    expect(full.get('frame-ancestors')).toEqual(["'none'"]);
    expect(full.get('object-src')).toEqual(["'none'"]);
    expect(full.get('base-uri')).toEqual(["'self'"]);
    expect(full.get('form-action')).toEqual(["'self'"]);
  });

  it('keeps nothing report-only in the open-source policy', () => {
    expect(header('Content-Security-Policy-Report-Only')).toBeUndefined();
  });
});

describe('public/.assetsignore', () => {
  it('keeps the Vite build manifest out of the published assets', () => {
    const lines = readFileSync(new URL('../public/.assetsignore', import.meta.url), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim());
    expect(lines).toContain('.vite');
  });
});
