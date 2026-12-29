/**
 * Sign-up attribution: where a visitor came from, first touch only. The marketing site adds the
 * visit's UTMs, its landing page (`landing`, host and path) and the site that sent it (`referrer`)
 * to its sign-up links. The Desk reads them from the address
 * it was opened at, before the router can drop them, keeps them for the tab in sessionStorage
 * (first-party, gone when the tab closes; no cookie) and sends them with the sign-up form. The API
 * cleans them again and an edition may store them (`recordSignUpAttribution`). A visit straight to
 * the Desk counts its own first page and referrer.
 */

import { BRAND_URL } from '@knoqra/brand';

/** What the sign-up request body's `attribution` holds (apps/api/src/auth/sign-up-attribution.ts). */
export interface Attribution {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  landingPage?: string;
  referrer?: string;
}

const KEY = 'kq-first-touch';
const MAX = { utm: 100, landingPage: 300, referrer: 255 } as const;

const PARAMS = {
  utmSource: 'utm_source',
  utmMedium: 'utm_medium',
  utmCampaign: 'utm_campaign',
  landingPage: 'landing',
  referrer: 'referrer',
} as const satisfies Record<keyof Attribution, string>;

function line(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = [
    ...value
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ]
    .slice(0, max)
    .join('')
    .trim();
  return text || undefined;
}

/** Whether `host` is the Desk's own, or the KNOQRA site or one of its subdomains. */
function ownSite(host: string, desk: string): boolean {
  const site = new URL(BRAND_URL).host;
  return host === desk || host === site || host.endsWith(`.${site}`);
}

/** Keeps only the fields with a value, each clean and clipped. */
function cleaned(raw: Partial<Record<keyof Attribution, unknown>>): Attribution | null {
  const out: Attribution = {};
  for (const key of Object.keys(PARAMS) as (keyof Attribution)[]) {
    const max = key === 'landingPage' || key === 'referrer' ? MAX[key] : MAX.utm;
    const value = line(raw[key], max);
    if (value) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Whether the address carries the site's first touch: the site always sends `landing`. */
function carriesSiteTouch(url: URL): boolean {
  return url.searchParams.has(PARAMS.landingPage);
}

/**
 * The first touch of a Desk visit opened at `href`, sent by `referrer` (document.referrer). The
 * site's parameters when the address carries them; otherwise any UTMs on the address (a campaign
 * link straight to the Desk) with this page and the sending site, unless that is the KNOQRA site
 * or the Desk itself. A Desk page counts by its first path segment only (`app.knoqra.app/invite`):
 * some Desk paths carry a token.
 */
export function attributionOf(href: string, referrer: string): Attribution | null {
  const url = new URL(href);
  const params = url.searchParams;
  const fromSite = carriesSiteTouch(url);
  let referrerHost: string | undefined;
  try {
    const host = referrer ? new URL(referrer).host.toLowerCase() : '';
    if (host && !ownSite(host, url.host)) referrerHost = host;
  } catch {
    referrerHost = undefined;
  }
  return cleaned({
    utmSource: params.get(PARAMS.utmSource),
    utmMedium: params.get(PARAMS.utmMedium),
    utmCampaign: params.get(PARAMS.utmCampaign),
    landingPage: fromSite ? params.get(PARAMS.landingPage) : `${url.host}/${firstSegment(url)}`,
    referrer: fromSite ? params.get(PARAMS.referrer) : referrerHost,
  });
}

function firstSegment(url: URL): string {
  return url.pathname.split('/').find(Boolean) ?? '';
}

let current: Attribution | null = null;

/** What the tab keeps: the touch, and whether it came from the site's link. */
interface StoredTouch {
  touch: Attribution;
  fromSite: boolean;
}

function readStored(storage: Pick<Storage, 'getItem'> | null): StoredTouch | null {
  try {
    const text = storage?.getItem(KEY);
    if (!text) return null;
    const value = JSON.parse(text) as Record<string, unknown> | null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const touch = cleaned(value);
    return touch ? { touch, fromSite: value.fromSite === true } : null;
  } catch {
    return null;
  }
}

/** A touch the Desk noted on its own, with no campaign: the site's touch may replace it. */
function bareDeskTouch(stored: StoredTouch): boolean {
  const { touch } = stored;
  return !stored.fromSite && !touch.utmSource && !touch.utmMedium && !touch.utmCampaign;
}

/**
 * Whether this build keeps the first touch: only when VITE_FIRST_TOUCH is `on` at build time. Off
 * by default, so nothing is noted or sent until the privacy policy says so.
 */
export function firstTouchOn(
  value: string | undefined = import.meta.env.VITE_FIRST_TOUCH,
): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'on';
}

/**
 * Notes the tab's first touch: once per tab, so a later page or a reload never replaces it. The one
 * exception: a bare touch the Desk noted itself (the visitor opened a Desk page first) gives way to
 * the site's touch when a link from the site brings it. Run at start-up, before the router
 * redirects. Never throws.
 */
export function captureAttribution(
  href: string = window.location.href,
  referrer: string = document.referrer,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeSessionStorage(),
): void {
  const stored = readStored(storage);
  let fromSite = false;
  try {
    fromSite = carriesSiteTouch(new URL(href));
  } catch {
    fromSite = false;
  }
  if (stored && !(fromSite && bareDeskTouch(stored))) {
    current = stored.touch;
    return;
  }
  try {
    current = attributionOf(href, referrer) ?? stored?.touch ?? null;
  } catch {
    // An address that is not a URL: keep what the tab has.
    current = stored?.touch ?? null;
    return;
  }
  try {
    if (current && current !== stored?.touch) {
      storage?.setItem(KEY, JSON.stringify({ ...current, fromSite }));
    }
  } catch {
    // Storage that refuses: keep it in memory.
  }
}

/** The tab's first touch for the sign-up request, or null when there is none. */
export function signUpAttribution(): Attribution | null {
  return current;
}

/** Forgets the first touch in memory (tests). */
export function resetAttribution(): void {
  current = null;
}

function safeSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
