// Finishes dist/_headers after `vite build` (the package's build script runs it):
//
// 1. INLINE_SCRIPT_HASHES in script-src becomes the 'sha256-...' source of each inline script in
//    the built HTML (index.html's saved-theme script, stale build reload and first-paint outline
//    picker), so the policy needs no 'unsafe-inline' for scripts. A changed or added script never
//    ships with a stale or missing hash.
// 2. An edition's own sources are added to the full policy (the line that has default-src). KNOQRA
//    Cloud keeps them in apps/web/pro/security-headers.mjs, which the open-source tree does not
//    have; there, nothing is added.
// 3. A directive the edition cannot yet prove safe to enforce moves out of the enforced policy into
//    a Content-Security-Policy-Report-Only line after it: the browser reports what it would block
//    and blocks nothing for it. The open-source tree keeps every directive enforced.
//
// It fails the build when the token is missing, when a source or a directive is malformed, or when
// a header line grows past Cloudflare's 2,000-character limit.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TOKEN = 'INLINE_SCRIPT_HASHES';
/** Cloudflare's limit for one header in a _headers file. */
export const MAX_HEADER_LENGTH = 2000;

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const DATA_TYPES = new Set(['application/ld+json', 'application/json', 'text/plain']);
/** A header line of either policy, with its value. */
const POLICY_LINE = /^(\s+Content-Security-Policy(?:-Report-Only)?:\s*)(.*)$/;
/** The enforced policy's header line: its indent and value. */
const ENFORCED_LINE = /^(\s+)Content-Security-Policy:\s*(.*)$/;
/** One CSP source expression: no spaces, no `;` or `,`, no quotes other than a keyword's. */
const SOURCE = /^(?:'[a-z0-9+/=-]+'|[a-z][a-z0-9+.-]*:(?:\/\/[^\s;,']+)?|[^\s;,':]+(?::\d+)?)$/i;

/** The CSP source for one inline script: 'sha256-<base64>'. */
export function hashSource(body) {
  return `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;
}

/** The inline scripts of one HTML page that a browser runs: no src, not a data block. */
export function inlineScripts(html) {
  const found = [];
  for (const match of html.matchAll(SCRIPT)) {
    const attrs = match[1];
    if (/\ssrc\s*=/i.test(attrs)) continue;
    const type = /\stype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
    if (type && DATA_TYPES.has(type)) continue;
    found.push(match[2]);
  }
  return found;
}

/** Every inline script hash across the pages, sorted, without duplicates. */
export function scriptHashes(pages) {
  const hashes = new Set();
  for (const html of pages) for (const body of inlineScripts(html)) hashes.add(hashSource(body));
  return [...hashes].sort();
}

/** The _headers text with the token replaced by the hashes. */
export function fillHashes(template, hashes) {
  if (!template.includes(TOKEN)) throw new Error(`_headers has no ${TOKEN} token`);
  const filled = template.replace(TOKEN, () => hashes.join(' '));
  if (filled.includes(TOKEN)) throw new Error(`_headers has more than one ${TOKEN} token`);
  return filled;
}

/** A policy value as [name, sources] pairs, in order. */
function parsePolicy(value) {
  return value
    .split(';')
    .map((part) => part.trim().split(/\s+/))
    .filter((tokens) => tokens[0])
    .map(([name, ...sources]) => [name, sources]);
}

/** A policy as its header value. */
function formatPolicy(policy) {
  return policy.map(([name, list]) => [name, ...list].join(' ')).join('; ');
}

/**
 * Adds `sources` ({ directive: [source, ...] }) to the full policy: every policy line that has a
 * default-src. A directive that gains a source loses 'none'; a missing directive starts from
 * default-src's sources, so it never allows less than before. A policy line without default-src is
 * left as it is.
 */
export function addSources(template, sources) {
  const entries = Object.entries(sources ?? {});
  for (const [directive, list] of entries) {
    if (!/^[a-z-]+$/.test(directive)) throw new Error(`${directive}: not a CSP directive`);
    for (const source of list) {
      if (typeof source !== 'string' || !SOURCE.test(source)) {
        throw new Error(`${JSON.stringify(source)} (${directive}): not a CSP source`);
      }
    }
  }
  if (entries.length === 0) return template;
  return template
    .split('\n')
    .map((line) => {
      const match = POLICY_LINE.exec(line);
      if (!match) return line;
      const policy = parsePolicy(match[2]);
      const fallback = policy.find(([name]) => name === 'default-src');
      if (!fallback) return line;
      for (const [directive, list] of entries) {
        let entry = policy.find(([name]) => name === directive);
        if (!entry) {
          entry = [directive, [...fallback[1]]];
          policy.push(entry);
        }
        entry[1] = entry[1].filter((s) => s !== "'none'");
        for (const source of list) if (!entry[1].includes(source)) entry[1].push(source);
      }
      return match[1] + formatPolicy(policy);
    })
    .join('\n');
}

/**
 * Moves the `names` directives out of the enforced full policy (the Content-Security-Policy line
 * that has default-src) into a Content-Security-Policy-Report-Only line right after it. Left out of
 * the enforced policy, such a directive restricts nothing, and the browser still reports what it
 * would block. Only directives that do not fall back to default-src can move: a fetch directive
 * (`*-src`) left out would fall back to default-src and stay enforced. A name the policy does not
 * have fails the build, so a typo never leaves a directive enforced unnoticed.
 */
export function reportOnly(template, names) {
  const list = names ?? [];
  for (const name of list) {
    if (typeof name !== 'string' || !/^[a-z-]+$/.test(name)) {
      throw new Error(`${JSON.stringify(name)}: not a CSP directive`);
    }
    if (name.endsWith('-src')) {
      throw new Error(
        `${name}: a fetch directive falls back to default-src, so it cannot be report-only`,
      );
    }
  }
  if (list.length === 0) return template;
  let moved = false;
  const out = template.split('\n').map((line) => {
    const match = ENFORCED_LINE.exec(line);
    if (!match) return line;
    const policy = parsePolicy(match[2]);
    if (!policy.some(([name]) => name === 'default-src')) return line;
    for (const name of list) {
      if (!policy.some(([directive]) => directive === name)) {
        throw new Error(`${name}: not in the enforced policy`);
      }
    }
    moved = true;
    const kept = policy.filter(([name]) => !list.includes(name));
    const reported = policy.filter(([name]) => list.includes(name));
    return [
      `${match[1]}Content-Security-Policy: ${formatPolicy(kept)}`,
      `${match[1]}Content-Security-Policy-Report-Only: ${formatPolicy(reported)}`,
    ].join('\n');
  });
  if (!moved) throw new Error('_headers has no enforced policy with default-src');
  return out.join('\n');
}

/** Throws when a line is longer than Cloudflare accepts for one header. */
function checkLength(text) {
  for (const line of text.split('\n')) {
    if (line.length > MAX_HEADER_LENGTH) {
      throw new Error(
        `a _headers line is ${line.length} characters, over Cloudflare's ${MAX_HEADER_LENGTH}: trim the policy`,
      );
    }
  }
  return text;
}

/**
 * The finished _headers text: hashes of the pages' inline scripts, then the edition's sources,
 * then the edition's report-only directives.
 */
export function finishHeaders(template, { pages, sources, reportOnly: names }) {
  const filled = addSources(fillHashes(template, scriptHashes(pages)), sources);
  return checkLength(reportOnly(filled, names));
}

/** Every .html file under a folder. */
function htmlFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name));
}

/** The edition's sources and report-only directives, or none in the open-source tree. */
async function editionPolicy() {
  const file = fileURLToPath(new URL('../pro/security-headers.mjs', import.meta.url));
  if (!existsSync(file)) return { sources: {}, reportOnly: [] };
  // A variable specifier, as in apps/api/vitest.config.ts: the open-source tree has no such file.
  const edition = await import(pathToFileURL(file).href);
  return { sources: edition.cspSources ?? {}, reportOnly: edition.cspReportOnly ?? [] };
}

const isMain =
  process.argv[1] !== undefined &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);

if (isMain) {
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  const headersPath = join(dist, '_headers');
  const pages = htmlFiles(dist).map((file) => readFileSync(file, 'utf8'));
  const { sources, reportOnly: names } = await editionPolicy();
  const finished = finishHeaders(readFileSync(headersPath, 'utf8'), {
    pages,
    sources,
    reportOnly: names,
  });
  writeFileSync(headersPath, finished);
  const added = Object.values(sources).flat().length;
  const reported = names.length ? names.join(', ') : 'none';
  process.stdout.write(
    `security-headers: ${scriptHashes(pages).length} inline script hashes from ${pages.length} page(s), ${added} edition source(s), report-only: ${reported}, in dist/_headers\n`,
  );
}
