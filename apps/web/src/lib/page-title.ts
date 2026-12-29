import { BRAND_NAME } from '@knoqra/brand';
import { useMatches } from '@tanstack/react-router';
import { useEffect } from 'react';

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    /**
     * The page's name: shown in the shell's top bar and, as "<title> · KNOQRA", in the browser
     * tab. A fixed word for the kind of page ("Contact", never the contact's name), so the tab
     * title never carries a person's name, number or other data.
     */
    title?: string;
  }
}

/** The name of the page the router could not find, for the tab title. */
export const NOT_FOUND_TITLE = 'Page not found';

/** What the browser tab says for a page: "Inbox · KNOQRA", or "KNOQRA" for a page with no name. */
export function documentTitle(title: string | undefined): string {
  return title ? `${title} · ${BRAND_NAME}` : BRAND_NAME;
}

/** The part of a route match the title reads. */
interface TitledMatch {
  status: string;
  _notFound?: boolean | undefined;
  staticData?: { title?: string | undefined } | undefined;
}

/**
 * The open page's name: the deepest matched route that has one (a layout route has none), or
 * NOT_FOUND_TITLE when the router shows its not-found screen.
 */
export function routeTitle(matches: readonly TitledMatch[]): string | undefined {
  if (matches.some((m) => m._notFound || m.status === 'notFound')) return NOT_FOUND_TITLE;
  return matches.findLast((m) => m.staticData?.title)?.staticData?.title;
}

/** The tab title of the open page, kept here so the incoming call alert can put it back. */
let current: string = BRAND_NAME;

/** The tab title the open page set, without the incoming call alert's flashing. */
export function pageTitleNow(): string {
  return current;
}

/** Sets the tab title for the open page. */
export function setPageTitle(title: string | undefined): void {
  current = documentTitle(title);
  document.title = current;
}

/**
 * Keeps the browser tab's title on the open page's name. Called once, in the root route, so every
 * page (signed in or out, an edition's pages and the not-found screen) gets its title from its
 * route's `staticData.title` and nowhere else.
 */
export function useDocumentTitle(): void {
  const title = useMatches({ select: routeTitle });
  useEffect(() => setPageTitle(title), [title]);
}
