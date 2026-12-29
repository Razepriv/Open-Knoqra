import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type Manifest, SDKS, scriptsOutsideSdks } from './sdk-chunks';

const SENTRY = 'src/lib/observability/sentry-sdk.ts';

// The shape of a real build: a lazy route with a shared chunk and a nested lazy route, an SDK
// entry that imports the entry chunk and a shared chunk back plus a vendor chunk only it uses, a
// service worker outside the import graph, and a font.
const manifest: Manifest = {
  'index.html': {
    file: 'assets/index-a.js',
    isEntry: true,
    imports: ['_rolldown-runtime-b.js'],
    dynamicImports: ['src/routes/contacts.tsx', SENTRY],
  },
  '_rolldown-runtime-b.js': { file: 'assets/rolldown-runtime-b.js' },
  'src/routes/contacts.tsx': {
    file: 'assets/contacts-c.js',
    imports: ['index.html', '_shared-d.js'],
    dynamicImports: ['src/routes/contacts.$contactId.tsx'],
  },
  '_shared-d.js': { file: 'assets/shared-d.js' },
  'src/routes/contacts.$contactId.tsx': { file: 'assets/contact-e.js' },
  [SENTRY]: {
    file: 'assets/sentry-sdk-f.js',
    imports: ['index.html', '_shared-d.js', '_vendor-g.js'],
  },
  '_vendor-g.js': { file: 'assets/vendor-g.js' },
  'pro/push-sw.js': { file: 'assets/push-sw-h.js' },
  'node_modules/font.woff2': { file: 'assets/font-i.woff2' },
};

describe('scriptsOutsideSdks', () => {
  it('keeps every script but the SDK entry and the chunk only it imports', () => {
    expect(scriptsOutsideSdks(manifest, [SENTRY]).sort()).toEqual([
      '_rolldown-runtime-b.js',
      '_shared-d.js',
      'index.html',
      'pro/push-sw.js',
      'src/routes/contacts.$contactId.tsx',
      'src/routes/contacts.tsx',
    ]);
  });

  it('keeps the SDK entry and its vendor chunk when they are not named as an SDK', () => {
    expect(scriptsOutsideSdks(manifest, [])).toEqual(
      expect.arrayContaining([SENTRY, '_vendor-g.js']),
    );
  });

  it('fails loudly when the manifest has no entry for index.html', () => {
    expect(() => scriptsOutsideSdks({}, [])).toThrow(/rebuild the Desk/);
  });
});

describe('SDKS', () => {
  it('names entry modules that exist, so a rename cannot leave the check reading nothing', () => {
    for (const sdk of SDKS) {
      expect(existsSync(new URL(`../${sdk.entry}`, import.meta.url)), sdk.entry).toBe(true);
    }
  });
});
