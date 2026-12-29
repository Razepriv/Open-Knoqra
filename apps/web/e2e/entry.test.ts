import { describe, expect, it } from 'vitest';
import { entryPath, pageCodeMatcher } from './entry';

describe('entryPath', () => {
  it('is the source path on the dev server, without reading a manifest', () => {
    expect(
      entryPath(false, () => {
        throw new Error('read');
      }),
    ).toBe('/src/main.tsx');
  });

  it("is the build's hashed entry for index.html when the build is served", () => {
    const manifest = JSON.stringify({
      'index.html': { file: 'assets/index-D035o6Tg.js', isEntry: true },
      'src/routes/contacts.index.tsx': { file: 'assets/contacts.index-BDtvWCT-.js' },
    });
    expect(entryPath(true, () => manifest)).toBe('/assets/index-D035o6Tg.js');
  });

  it('fails when the manifest has no entry for index.html', () => {
    const manifest = JSON.stringify({ 'src/main.tsx': { file: 'assets/main-1.js' } });
    expect(() => entryPath(true, () => manifest)).toThrow(/no entry script for index.html/);
  });
});

describe('pageCodeMatcher', () => {
  const route = 'src/routes/_app/contacts.index.tsx';
  const at = (path: string) => new URL(path, 'http://localhost:5173');

  it("matches the dev server's split module for that route only, without reading a manifest", () => {
    const matches = pageCodeMatcher(false, route, () => {
      throw new Error('read');
    });
    expect(matches(at('/src/routes/_app/contacts.index.tsx?tsr-split=component'))).toBe(true);
    expect(matches(at('/src/routes/_app/contacts.index.tsx?tsr-split=component&t=1'))).toBe(true);
    // The route file itself (its loader and options) still loads.
    expect(matches(at('/src/routes/_app/contacts.index.tsx'))).toBe(false);
    expect(matches(at('/src/routes/_app/contacts.$contactId.tsx?tsr-split=component'))).toBe(false);
  });

  it("matches the build's hashed file for that route only", () => {
    const manifest = JSON.stringify({
      'src/routes/_app/contacts.index.tsx?tsr-split=component': {
        file: 'assets/contacts.index-BWBiGiJw.js',
      },
      'src/routes/_app/contacts.import.tsx?tsr-split=component': {
        file: 'assets/contacts.import-CAE5KzY8.js',
      },
      '_contacts-B_Y-HLfz.js': { file: 'assets/contacts-B_Y-HLfz.js' },
    });
    const matches = pageCodeMatcher(true, route, () => manifest);
    expect(matches(at('/assets/contacts.index-BWBiGiJw.js'))).toBe(true);
    expect(matches(at('/assets/contacts-B_Y-HLfz.js'))).toBe(false);
    expect(matches(at('/assets/contacts.import-CAE5KzY8.js'))).toBe(false);
    expect(matches(at('/src/routes/_app/contacts.index.tsx?tsr-split=component'))).toBe(false);
  });

  it('fails when the manifest has no page code for the route', () => {
    const manifest = JSON.stringify({ 'index.html': { file: 'assets/index-1.js', isEntry: true } });
    expect(() => pageCodeMatcher(true, route, () => manifest)).toThrow(
      /no page code for src\/routes\/_app\/contacts.index.tsx/,
    );
  });
});
