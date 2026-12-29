import { readFileSync } from 'node:fs';

type Manifest = Record<string, { file?: string; isEntry?: boolean }>;

/** True when the E2E serves the production build (dist/) instead of the dev server. */
const SERVE_BUILD = process.env.KNOQRA_E2E_BUILD === '1';

const readBuildManifest = (): string =>
  readFileSync(new URL('../dist/.vite/manifest.json', import.meta.url), 'utf8');

/**
 * The path the browser requests for the Desk's entry script. Vite's dev server serves it by its
 * source path. The production build (served when KNOQRA_E2E_BUILD=1) gives it a hashed name,
 * which the build's manifest records under index.html.
 */
export function entryPath(serveBuild: boolean, readManifest: () => string): string {
  if (!serveBuild) return '/src/main.tsx';
  const entry = (JSON.parse(readManifest()) as Manifest)['index.html'];
  if (!entry?.isEntry || !entry.file) {
    throw new Error(
      'dist/.vite/manifest.json names no entry script for index.html: rebuild the Desk.',
    );
  }
  return `/${entry.file}`;
}

const ENTRY = entryPath(SERVE_BUILD, readBuildManifest);

/** The request for the Desk's entry script, in whichever form the E2E serves the Desk. */
export const isEntry = (url: URL): boolean => url.pathname === ENTRY;

/**
 * Matches the request for a page's code, which the router's plugin splits out of the route file
 * (`routeFile` is its path in apps/web, such as `src/routes/_app/contacts.index.tsx`). The dev
 * server serves it by that path with `?tsr-split=component`. The build gives it a hashed file
 * (`/assets/contacts.index-<hash>.js`), which the manifest records under the same path and query.
 */
export function pageCodeMatcher(
  serveBuild: boolean,
  routeFile: string,
  readManifest: () => string,
): (url: URL) => boolean {
  if (!serveBuild) {
    const path = `/${routeFile}`;
    return (url) => url.pathname === path && url.searchParams.get('tsr-split') === 'component';
  }
  const file = (JSON.parse(readManifest()) as Manifest)[`${routeFile}?tsr-split=component`]?.file;
  if (!file) {
    throw new Error(
      `dist/.vite/manifest.json names no page code for ${routeFile}: rebuild the Desk.`,
    );
  }
  const path = `/${file}`;
  return (url) => url.pathname === path;
}

/** The request for the page code of `routeFile`, in whichever form the E2E serves the Desk. */
export const isPageCode = (routeFile: string): ((url: URL) => boolean) =>
  pageCodeMatcher(SERVE_BUILD, routeFile, readBuildManifest);
