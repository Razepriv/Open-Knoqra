import type { Database } from '@knoqra/db';
import type { Env } from '../env';
import { logger } from '../lib/logger';

/**
 * Where a new account came from, first touch only, as the sign-up form sends it (`attribution` in
 * the `/sign-up/email` body, an extra field Better Auth ignores, like `newsletter`). The marketing
 * site adds the visitor's UTMs, the first page they opened and the site that sent them to its
 * sign-up links; the Desk keeps them for the browser tab and sends them with the form. Only for
 * growth reports: anyone can type any value, so nothing else ever trusts it.
 */
export interface SignUpAttribution {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  /** The first page opened, host and path (`knoqra.app/pricing/`): never a query or a fragment. */
  landingPage: string | null;
  /** The site that sent the visitor, as a host (`google.com`). */
  referrer: string | null;
}

/** The longest value each field keeps (the Pro table's checks match). */
export const ATTRIBUTION_MAX = { utm: 100, landingPage: 300, referrer: 255 } as const;

// Control and format characters (zero-width, direction marks): never kept.
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/;

/** One line of text: invisible characters out, runs of spaces as one, clipped; '' as null. */
function line(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return [...text].slice(0, max).join('').trim() || null;
}

/** `knoqra.app/pricing/` from a page given with or without a scheme; query and fragment cut. */
function page(value: unknown): string | null {
  const text = line(value, 2_000);
  if (!text) return null;
  const bare = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[?#]/)[0] ?? '';
  return line(bare, ATTRIBUTION_MAX.landingPage);
}

/** A host (`google.com`) from a host or a full address; anything else is null. */
function host(value: unknown): string | null {
  const text = line(value, 2_000)?.toLowerCase();
  if (!text) return null;
  let candidate = text;
  if (text.includes('/')) {
    try {
      candidate = new URL(text.includes('://') ? text : `https://${text}`).host;
    } catch {
      return null;
    }
  }
  return candidate.length <= ATTRIBUTION_MAX.referrer && HOST.test(candidate) ? candidate : null;
}

/** Cleans what a sign-up form sent; null when it is not an object or holds nothing usable. */
export function cleanAttribution(value: unknown): SignUpAttribution | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const cleaned: SignUpAttribution = {
    utmSource: line(raw.utmSource, ATTRIBUTION_MAX.utm),
    utmMedium: line(raw.utmMedium, ATTRIBUTION_MAX.utm),
    utmCampaign: line(raw.utmCampaign, ATTRIBUTION_MAX.utm),
    landingPage: page(raw.landingPage),
    referrer: host(raw.referrer),
  };
  return Object.values(cleaned).some((v) => v !== null) ? cleaned : null;
}

/** The `attribution` of a `/sign-up/email` request, cleaned, or null for any other request. */
export function signUpAttribution(
  ctx: { path?: string; body?: unknown } | null | undefined,
): SignUpAttribution | null {
  if (ctx?.path !== '/sign-up/email') return null;
  return cleanAttribution((ctx.body as { attribution?: unknown } | null | undefined)?.attribution);
}

/**
 * Hands a new account's first touch to each extension that keeps it. Never throws: a sign-up must
 * not fail over a growth report. The values are never logged.
 */
export async function recordSignUpAttribution(
  env: Pick<Env, 'EXTENSIONS'>,
  db: Database,
  userId: string,
  attribution: SignUpAttribution | null,
): Promise<void> {
  if (!attribution) return;
  for (const extension of env.EXTENSIONS ?? []) {
    if (!extension.recordSignUpAttribution) continue;
    try {
      await extension.recordSignUpAttribution(db, { userId, attribution });
    } catch (error) {
      logger.error('auth.attribution_record_failed', {
        userId,
        extension: extension.name,
        // The Error itself, so the logger redacts a failed query's values.
        error: error instanceof Error ? error : 'unknown',
      });
    }
  }
}
