import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ExpectedResponse } from './guards';

interface OpenApiDocument {
  paths: Record<string, unknown>;
}

/** An OpenAPI path template, such as `/api/v1/example/{id}`, as a test of a URL path. */
export function pathPattern(template: string): RegExp {
  const source = template
    .split(/\{[^}]+\}/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]+');
  return new RegExp(`^${source}$`);
}

/** The paths the Cloud document lists and the core document does not, in document order. */
export function cloudOnlyPaths(cloud: OpenApiDocument, core: OpenApiDocument): string[] {
  const served = new Set(Object.keys(core.paths));
  return Object.keys(cloud.paths).filter((path) => !served.has(path));
}

const CLOUD_DOC = fileURLToPath(
  new URL('../../../../packages/api-client/pro/openapi.json', import.meta.url),
);
const CORE_DOC = fileURLToPath(
  new URL('../../../../packages/api-client/openapi.json', import.meta.url),
);

const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as OpenApiDocument;

/**
 * 404s from the routes only KNOQRA Cloud's API serves. The E2E API is the open-source core Worker
 * (`wrangler.jsonc`) in every tree, so where the Desk carries the Cloud extension, its own panels
 * (the setup bar, Numbers, Billing) ask for these routes and the core answers 404. That is a gap
 * in this test stack, not a page fault: the Cloud API's own tests cover the routes. The
 * open-source tree has no Cloud document, so there this list is empty.
 */
export const CLOUD_ROUTES_NOT_SERVED: readonly ExpectedResponse[] = existsSync(CLOUD_DOC)
  ? cloudOnlyPaths(read(CLOUD_DOC), read(CORE_DOC)).map((path) => ({
      path: pathPattern(path),
      status: 404,
      reason: 'A KNOQRA Cloud route: the core API under test does not serve it.',
    }))
  : [];
