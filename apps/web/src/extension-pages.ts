import { type AnyRoute, createRoute } from '@tanstack/react-router';
import { type DeskPage, type DeskPublicPage, deskExtensions } from './extensions';
import { Route as ShellRoute } from './routes/_app';

/** A route's children as an array, whichever form the route tree holds them in. */
function childrenOf(route: AnyRoute): AnyRoute[] {
  const current = route.children;
  return Array.isArray(current)
    ? current
    : Object.values((current ?? {}) as Record<string, AnyRoute>);
}

/**
 * Adds every extension page as a code-based route, next to the file routes in routeTree.gen.ts:
 * shell pages under the signed-in shell (`/_app`), public pages at the root beside the sign-in
 * page. Runs once, before the router is created. With no extensions (the open-source build) the
 * tree is returned untouched.
 */
export function withExtensionPages<T extends AnyRoute>(
  tree: T,
  pages: readonly DeskPage[] = deskExtensions().flatMap((e) => e.pages ?? []),
  shell: AnyRoute = ShellRoute as unknown as AnyRoute,
  publicPages: readonly DeskPublicPage[] = deskExtensions().flatMap((e) => e.publicPages ?? []),
): T {
  if (pages.length > 0) {
    const extra = pages.map((page) =>
      createRoute({
        getParentRoute: () => shell,
        path: page.path,
        staticData: { title: page.title },
        component: page.component,
        pendingComponent: page.pendingComponent,
      }),
    );
    shell.addChildren([...childrenOf(shell), ...extra]);
  }
  if (publicPages.length > 0) {
    const root = tree as unknown as AnyRoute;
    const extra = publicPages.map((page) =>
      createRoute({
        getParentRoute: () => root,
        path: page.path,
        staticData: { title: page.title },
        component: page.component,
        pendingComponent: page.pendingComponent,
      }),
    );
    root.addChildren([...childrenOf(root), ...extra]);
  }
  return tree;
}
