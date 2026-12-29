// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLoadError, markReloadFor, mayReloadFor } from './load-error';

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('isLoadError', () => {
  it('knows each browser wording of a failed lazy import', () => {
    expect(isLoadError(new TypeError('Failed to fetch dynamically imported module: /x.js'))).toBe(
      true,
    );
    expect(isLoadError(new TypeError('error loading dynamically imported module: /x.js'))).toBe(
      true,
    );
    expect(isLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    // Safari and every iOS browser, when the host answers a missing file with the page.
    expect(isLoadError(new TypeError("'text/html' is not a valid JavaScript MIME type."))).toBe(
      true,
    );
  });

  it('leaves other errors alone', () => {
    expect(isLoadError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(
      false,
    );
    expect(isLoadError(new Error('Failed to fetch'))).toBe(false);
  });
});

describe('mayReloadFor', () => {
  const stale = new TypeError(
    'Failed to fetch dynamically imported module: https://desk.example/assets/contacts.index-AbCd1234.js',
  );
  // Safari and every iOS browser: the wording names no file.
  const safari = new TypeError("'text/html' is not a valid JavaScript MIME type.");

  /** Puts the page on a build: index.html loads each build's entry script by its own name. */
  function runBuild(hash: string): void {
    document.querySelector('script[type="module"][src]')?.remove();
    const entry = document.createElement('script');
    entry.type = 'module';
    entry.src = `https://desk.example/assets/index-${hash}.js`;
    document.head.append(entry);
  }

  afterEach(() => {
    document.querySelector('script[type="module"][src]')?.remove();
  });

  it('allows one reload per failing file', () => {
    expect(mayReloadFor(stale)).toBe(true);
    expect(markReloadFor(stale)).toBe(true);
    expect(mayReloadFor(stale)).toBe(false);
    // The next deploy's file is another failure.
    expect(
      mayReloadFor(
        new TypeError(
          'Failed to fetch dynamically imported module: https://desk.example/assets/contacts.index-Zz9y8X7w.js',
        ),
      ),
    ).toBe(true);
  });

  it("allows one reload per build for Safari's wording, which names no file", () => {
    runBuild('AaAa1111');
    expect(mayReloadFor(safari)).toBe(true);
    expect(markReloadFor(safari)).toBe(true);
    // Any page of this build that fails the same way finds the mark, so nothing loops.
    expect(mayReloadFor(safari)).toBe(false);
    // The next deploy gets its own reload.
    runBuild('BbBb2222');
    expect(mayReloadFor(safari)).toBe(true);
  });

  it('says the mark is not stored when storage reads but takes no writes', () => {
    // Full storage, say: each load would find no mark and reload again.
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('full', 'QuotaExceededError');
      },
    });
    expect(mayReloadFor(stale)).toBe(true);
    expect(markReloadFor(stale)).toBe(false);
  });

  it('says the mark is not stored when a write is dropped without an error', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined });
    expect(markReloadFor(stale)).toBe(false);
  });

  it('never allows one without storage, so nothing can loop', () => {
    // Blocked site data: the browser throws on any use of storage.
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
    });
    expect(mayReloadFor(stale)).toBe(false);
  });
});
