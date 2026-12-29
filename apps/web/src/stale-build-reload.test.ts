// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * index.html's stale build guard: right after a deploy an edge can serve the previous index.html,
 * whose hashed scripts are gone. The page reloads once for that build while its outline is up.
 * The test runs the script exactly as index.html carries it, with `location` and `sessionStorage`
 * handed in, since a jsdom page cannot reload.
 */

// jsdom's import.meta.url is not a file URL; the tests run from the package folder.
const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
const GUARD = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1] ?? '')
  .find((body) => body.includes('Stale build'));

const listeners: EventListener[] = [];

afterEach(() => {
  for (const listener of listeners.splice(0)) window.removeEventListener('error', listener, true);
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  sessionStorage.clear();
});

/** A page as index.html builds it: the outline in #root, the entry script and its preload. */
function page({ entry = '/assets/index-old.js' } = {}) {
  document.body.innerHTML = '<div id="root"><div id="kq-outline" class="kq-o"></div></div>';
  const script = document.createElement('script');
  script.type = 'module';
  script.src = entry;
  const preload = document.createElement('link');
  preload.rel = 'modulepreload';
  preload.href = '/assets/rolldown-runtime-old.js';
  document.head.append(script, preload);
  return { script, preload };
}

/** Runs the guard as a fresh page load would, and returns its `location.reload`. */
function load(storage: Pick<Storage, 'getItem' | 'setItem'> = sessionStorage) {
  if (!GUARD) throw new Error('index.html has no stale build script');
  const reload = vi.fn();
  const add = (type: string, listener: EventListener, capture?: boolean) => {
    listeners.push(listener);
    window.addEventListener(type, listener, capture);
  };
  new Function('addEventListener', 'document', 'location', 'sessionStorage', GUARD)(
    add,
    document,
    { origin: window.location.origin, reload },
    storage,
  );
  return reload;
}

/** A resource that failed to load: an `error` event at the element, which does not bubble. */
const fail = (element: Element) => element.dispatchEvent(new Event('error'));

describe("index.html's stale build reload", () => {
  it('reloads once when the entry script fails to load while the outline shows', () => {
    const { script } = page();
    const reload = load();
    fail(script);
    expect(reload).toHaveBeenCalledTimes(1);

    // The reload got the same stale page: it stays as it is, with no loop.
    for (const listener of listeners.splice(0)) window.removeEventListener('error', listener, true);
    const again = page();
    const second = load();
    fail(again.script);
    fail(again.preload);
    expect(second).not.toHaveBeenCalled();
  });

  it('reloads for a failed module preload, once with the entry', () => {
    const { script, preload } = page();
    const reload = load();
    fail(preload);
    fail(script);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads again for a later build', () => {
    page();
    load();
    fail(document.querySelector('link[rel="modulepreload"]') as Element);
    for (const listener of listeners.splice(0)) window.removeEventListener('error', listener, true);
    document.head.innerHTML = '';
    const newer = page({ entry: '/assets/index-newer.js' });
    const reload = load();
    fail(newer.script);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('never reloads once the app has drawn over the outline', () => {
    const { script } = page();
    const reload = load();
    document.getElementById('kq-outline')?.remove();
    const chunk = document.createElement('link');
    chunk.rel = 'modulepreload';
    chunk.href = '/assets/billing-old.js';
    document.head.append(chunk);
    fail(chunk);
    fail(script);
    expect(reload).not.toHaveBeenCalled();
  });

  it('leaves other failures alone', () => {
    page();
    const reload = load();
    const image = document.createElement('img');
    image.src = '/assets/logo-old.png';
    const classic = document.createElement('script');
    classic.src = '/assets/classic.js';
    const elsewhere = document.createElement('script');
    elsewhere.type = 'module';
    elsewhere.src = 'https://cdn.example.test/module.js';
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = '/assets/index-old.css';
    document.body.append(image, classic, elsewhere, style);
    for (const element of [image, classic, elsewhere, style]) fail(element);
    // A script that loaded and then threw reports at the window, not at its element.
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload when it cannot keep its once-only mark', () => {
    const { script } = page();
    const reload = load({
      getItem: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
      setItem: () => undefined,
    });
    fail(script);
    expect(reload).not.toHaveBeenCalled();
  });
});
