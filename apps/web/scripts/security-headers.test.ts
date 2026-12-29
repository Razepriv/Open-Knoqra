import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  addSources,
  fillHashes,
  finishHeaders,
  hashSource,
  inlineScripts,
  MAX_HEADER_LENGTH,
  reportOnly,
  scriptHashes,
  TOKEN,
  // @ts-expect-error plain .mjs script without type declarations
} from './security-headers.mjs';

const sha = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const template = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

/** The value of a header line in a _headers text. */
function headerLine(text: string, name: string): string {
  const line = text.split('\n').find((l) => l.trimStart().startsWith(`${name}:`)) ?? '';
  return line.slice(line.indexOf(':') + 1).trim();
}

describe('inline script hashes', () => {
  it('hashes the exact bytes between the tags', () => {
    expect(hashSource('\n  a();\n    ')).toBe(sha('\n  a();\n    '));
  });

  it('finds inline scripts and skips src scripts and data blocks', () => {
    const html = [
      '<script>one()</script>',
      '<script type="module">two()</script>',
      '<script type="module" src="/src/main.tsx"></script>',
      '<script type="application/json">{"a":1}</script>',
    ].join('');
    expect(inlineScripts(html)).toEqual(['one()', 'two()']);
  });

  it("finds each of index.html's inline scripts (saved theme, stale build, first-paint outline)", () => {
    const scripts = inlineScripts(indexHtml);
    expect(scripts).toHaveLength(3);
    expect(scripts[0]).toContain("localStorage.getItem('knoqra.theme')");
    expect(scripts[1]).toContain('location.reload()');
    expect(scripts[2]).toContain("outline.setAttribute('data-skeleton', page)");
    expect(scriptHashes([indexHtml, indexHtml])).toEqual(scripts.map(sha).sort());
  });

  it('fills the token, and refuses a template without exactly one', () => {
    expect(fillHashes(`script-src 'self' ${TOKEN};`, ["'sha256-x'"])).toBe(
      "script-src 'self' 'sha256-x';",
    );
    expect(() => fillHashes("script-src 'self';", [])).toThrow(/no INLINE_SCRIPT_HASHES/);
    expect(() => fillHashes(`${TOKEN} ${TOKEN}`, [])).toThrow(/more than one/);
  });
});

describe("an edition's own sources", () => {
  const policy = [
    '/*',
    "  Content-Security-Policy: default-src 'self'; script-src 'self'; frame-src 'none'; img-src 'self' data:",
    "  Content-Security-Policy-Report-Only: form-action 'self'",
    '',
  ].join('\n');

  it('adds them to the full policy only, without duplicates', () => {
    const out = addSources(policy, {
      'script-src': ['https://pay.example.test', "'self'"],
      'img-src': ['https://img.example.test'],
    });
    expect(headerLine(out, 'Content-Security-Policy')).toBe(
      "default-src 'self'; script-src 'self' https://pay.example.test; frame-src 'none'; img-src 'self' data: https://img.example.test",
    );
    // A policy line without default-src is left as it is.
    expect(headerLine(out, 'Content-Security-Policy-Report-Only')).toBe("form-action 'self'");
  });

  it("drops 'none' from a directive that gains a source", () => {
    const out = addSources(policy, { 'frame-src': ['https://frame.example.test'] });
    expect(headerLine(out, 'Content-Security-Policy')).toContain(
      'frame-src https://frame.example.test;',
    );
  });

  it('starts a missing directive from default-src, so it allows no less than before', () => {
    const out = addSources(policy, { 'connect-src': ['https://api.example.test'] });
    expect(headerLine(out, 'Content-Security-Policy')).toMatch(
      /; connect-src 'self' https:\/\/api\.example\.test$/,
    );
  });

  it('refuses a source that would end the directive or the header', () => {
    for (const bad of ['https://a.test; script-src *', 'https://a.test\n  X: y', '']) {
      expect(() => addSources(policy, { 'script-src': [bad] })).toThrow(/not a CSP source/);
    }
  });

  it('leaves the template alone with no sources', () => {
    expect(addSources(policy, {})).toBe(policy);
  });
});

describe("an edition's report-only directives", () => {
  const policy = [
    '/*',
    "  Content-Security-Policy: default-src 'self'; script-src 'self'; form-action 'self'; frame-ancestors 'none'",
    '  X-Frame-Options: DENY',
    '',
  ].join('\n');

  it('moves them from the enforced policy into a report-only line after it', () => {
    const out = reportOnly(policy, ['form-action']);
    expect(out.split('\n')).toEqual([
      '/*',
      "  Content-Security-Policy: default-src 'self'; script-src 'self'; frame-ancestors 'none'",
      "  Content-Security-Policy-Report-Only: form-action 'self'",
      '  X-Frame-Options: DENY',
      '',
    ]);
  });

  it('refuses a fetch directive, which would stay enforced through default-src', () => {
    expect(() => reportOnly(policy, ['script-src'])).toThrow(/falls back to default-src/);
  });

  it('refuses a directive the policy does not have, or a malformed one', () => {
    expect(() => reportOnly(policy, ['form-actoin'])).toThrow(/not in the enforced policy/);
    expect(() => reportOnly(policy, ["form-action 'self'"])).toThrow(/not a CSP directive/);
  });

  it('refuses a template without an enforced full policy', () => {
    const framingOnly =
      "/*\n  Content-Security-Policy: frame-ancestors 'none'; form-action 'self'\n";
    expect(() => reportOnly(framingOnly, ['form-action'])).toThrow(/no enforced policy/);
  });

  it('leaves the template alone with none', () => {
    expect(reportOnly(policy, [])).toBe(policy);
    expect(reportOnly(policy, undefined)).toBe(policy);
  });
});

describe('the finished dist/_headers', () => {
  it("enforces the full policy, allows index.html's scripts by hash, and keeps every other header", () => {
    const out = finishHeaders(template, { pages: [indexHtml], sources: {} });
    const enforced = headerLine(out, 'Content-Security-Policy');
    expect(enforced).not.toContain(TOKEN);
    for (const body of inlineScripts(indexHtml)) expect(enforced).toContain(sha(body));
    expect(enforced).toMatch(/^default-src 'self'; script-src 'self' 'sha256-/);
    for (const directive of [
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-src 'none'",
    ]) {
      expect(enforced).toContain(directive);
    }
    // The open-source edition keeps nothing report-only.
    expect(out).not.toMatch(/^\s+Content-Security-Policy-Report-Only:/m);
    expect(headerLine(out, 'X-Frame-Options')).toBe('DENY');
    expect(out).toContain('Cache-Control: public, max-age=31536000, immutable');
  });

  it("moves an edition's report-only directives out of the enforced policy", () => {
    const out = finishHeaders(template, {
      pages: [indexHtml],
      sources: {},
      reportOnly: ['form-action'],
    });
    expect(headerLine(out, 'Content-Security-Policy')).not.toContain('form-action');
    expect(headerLine(out, 'Content-Security-Policy-Report-Only')).toBe("form-action 'self'");
  });

  it("refuses a header line longer than Cloudflare's limit", () => {
    const many = Array.from({ length: 60 }, (_, i) => `https://host-${i}.example.test`);
    expect(() =>
      finishHeaders(template, { pages: [indexHtml], sources: { 'connect-src': many } }),
    ).toThrow(/over Cloudflare/);
    expect(MAX_HEADER_LENGTH).toBe(2000);
  });
});
