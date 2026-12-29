// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  documentTitle,
  NOT_FOUND_TITLE,
  pageTitleNow,
  routeTitle,
  useDocumentTitle,
} from './page-title';

describe('documentTitle', () => {
  it('names the page, then KNOQRA', () => {
    expect(documentTitle('Inbox')).toBe('Inbox · KNOQRA');
  });

  it('is KNOQRA alone for a page with no name', () => {
    expect(documentTitle(undefined)).toBe('KNOQRA');
    expect(documentTitle('')).toBe('KNOQRA');
  });
});

describe('routeTitle', () => {
  const match = (title?: string, extra: object = {}) => ({
    status: 'success',
    staticData: title ? { title } : {},
    ...extra,
  });

  it('takes the deepest route that has a name, past a layout that has none', () => {
    expect(routeTitle([match(), match(), match('Contacts')])).toBe('Contacts');
    expect(routeTitle([match(), match('Settings'), match()])).toBe('Settings');
    expect(routeTitle([match()])).toBeUndefined();
  });

  it("names the not-found screen, whichever route's title is in the matches", () => {
    expect(routeTitle([match(undefined, { _notFound: true })])).toBe(NOT_FOUND_TITLE);
    expect(routeTitle([match(), match('Contact', { status: 'notFound' })])).toBe(NOT_FOUND_TITLE);
  });
});

describe('useDocumentTitle', () => {
  afterEach(() => {
    cleanup();
    document.title = '';
  });

  /** A router like the Desk's: the hook in the root, a layout with no name, named pages. */
  function deskLike(path: string) {
    const root = createRootRoute({
      component: () => {
        useDocumentTitle();
        return <Outlet />;
      },
      notFoundComponent: () => <p>Not found</p>,
    });
    const shell = createRoute({ getParentRoute: () => root, id: '_app', component: Outlet });
    const inbox = createRoute({
      getParentRoute: () => shell,
      path: '/inbox',
      staticData: { title: 'Inbox' },
      component: () => <p>Inbox</p>,
    });
    const contact = createRoute({
      getParentRoute: () => shell,
      path: '/contacts/$contactId',
      staticData: { title: 'Contact' },
      component: () => <p>Ana Silva</p>,
    });
    const signIn = createRoute({
      getParentRoute: () => root,
      path: '/sign-in',
      staticData: { title: 'Sign in' },
      component: () => <p>Sign in</p>,
    });
    shell.addChildren([inbox, contact]);
    root.addChildren([shell, signIn]);
    return createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: [path] }),
    });
  }

  async function open(path: string) {
    const router = deskLike(path);
    await act(async () => {
      await router.load();
      render(<RouterProvider router={router} />);
    });
    return router;
  }

  it('sets the tab title from the open route, signed in or out', async () => {
    const router = await open('/sign-in');
    expect(document.title).toBe('Sign in · KNOQRA');
    await act(() => router.navigate({ to: '/inbox' }));
    expect(document.title).toBe('Inbox · KNOQRA');
    expect(pageTitleNow()).toBe('Inbox · KNOQRA');
  });

  it("keeps a contact's name out of the tab title", async () => {
    await open('/contacts/c-1');
    expect(document.title).toBe('Contact · KNOQRA');
  });

  it('names the not-found screen', async () => {
    await open('/no-such-page');
    expect(document.title).toBe('Page not found · KNOQRA');
  });
});

const ROUTES = join(dirname(fileURLToPath(import.meta.url)), '..', 'routes');

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? routeFiles(path) : [path];
  });
}

describe('every page has its own title', () => {
  // The root and the signed-in shell are layouts: the page inside them names itself.
  const LAYOUTS = new Set(['__root.tsx', '_app.tsx']);
  const pages = routeFiles(ROUTES).filter(
    (path) => /\.tsx$/.test(path) && !LAYOUTS.has(relative(ROUTES, path)),
  );

  it('finds the route files', () => {
    expect(pages.length).toBeGreaterThan(10);
  });

  it.each(pages.map((path) => [relative(ROUTES, path), path]))(
    '%s sets staticData.title',
    (_name, path) => {
      expect(readFileSync(path, 'utf8')).toMatch(/staticData:\s*\{\s*title:\s*'[^']+'/);
    },
  );
});
