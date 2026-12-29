/** A chunk in Vite's build manifest (`dist/.vite/manifest.json`), as far as these checks read it. */
export type ManifestChunk = {
  file: string;
  isEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
};
export type Manifest = Record<string, ManifestChunk | undefined>;

/**
 * The observability SDKs. Each loads only through its lazy entry module, and its code carries a
 * string that no other code in the Desk does: Sentry's global carrier key, PostHog's log prefix.
 */
export const SDKS = [
  { name: 'Sentry', entry: 'src/lib/observability/sentry-sdk.ts', marker: '__SENTRY__' },
  { name: 'PostHog', entry: 'src/lib/observability/posthog-sdk.ts', marker: '[PostHog.js]' },
] as const;

/**
 * Manifest keys of every script in the build but the SDKs' own code: each `.js` file except the
 * SDK entries and the chunks that only they import. A chunk the Desk also reaches without them
 * (the runtime, shared app code) stays in, and so does a script outside the import graph, such as
 * a service worker.
 */
export function scriptsOutsideSdks(manifest: Manifest, sdkEntries: readonly string[]): string[] {
  if (!manifest['index.html']?.isEntry) {
    throw new Error(
      'dist/.vite/manifest.json names no entry chunk for index.html: rebuild the Desk.',
    );
  }
  const reach = (roots: readonly string[], skip: ReadonlySet<string>): Set<string> => {
    const seen = new Set<string>();
    const visit = (key: string): void => {
      const chunk = manifest[key];
      if (chunk === undefined || seen.has(key) || skip.has(key)) return;
      seen.add(key);
      for (const next of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) visit(next);
    };
    for (const root of roots) visit(root);
    return seen;
  };
  const desk = reach(['index.html'], new Set(sdkEntries));
  const sdks = reach(sdkEntries, new Set());
  return Object.keys(manifest).filter(
    (key) => manifest[key]?.file.endsWith('.js') === true && (desk.has(key) || !sdks.has(key)),
  );
}
