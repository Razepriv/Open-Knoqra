import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { checkWindow, checkWindows, clockLabel, type ZoneWindow } from './calling-window';
import { canonicalTimeZone } from './timezone';

/**
 * Where a +1 number rings, for the US calling rules (owner decision 2026-11-21): the United States
 * (the states, DC and the territories) or another country of the North American Numbering Plan
 * (Canada and the Caribbean, which have their own rules). The zone comes from the area code. An area
 * code that spans zones, or one this table does not list, has none and gets the conservative
 * window. Official (US DOT) zones only: places that unofficially keep another zone are not modelled.
 */

/** The five inhabited US territories with their own area codes. None observes daylight saving. */
export const US_TERRITORY_ZONES = {
  PR: 'America/Puerto_Rico',
  VI: 'America/St_Thomas',
  GU: 'Pacific/Guam',
  MP: 'Pacific/Saipan',
  AS: 'Pacific/Pago_Pago',
} as const;
export type UsTerritory = keyof typeof US_TERRITORY_ZONES;

const TERRITORY_AREA_CODES: ReadonlyMap<string, UsTerritory> = new Map([
  ['340', 'VI'],
  ['670', 'MP'],
  ['671', 'GU'],
  ['684', 'AS'],
  ['787', 'PR'],
  ['939', 'PR'],
]);

/**
 * Area codes wholly inside one zone, by zone, sorted. An overlay is added only once its state is
 * confirmed in NANPA's assignments; until then it gets the conservative window, so adding one can
 * only widen a window.
 */
export const US_AREA_CODES_BY_ZONE: Readonly<Record<string, string>> = {
  // CT, DE, DC, FL (not the Panhandle), GA, IN (east), KY (east), ME, MD, MA, MI (not 906), NH,
  // NJ, NY, NC, OH, PA, RI, SC, TN (Knoxville), VT, VA, WV.
  'America/New_York':
    '201 202 203 207 212 215 216 220 223 229 231 234 239 240 248 252 260 267 269 272 276 301 302 304 305 313 315 317 321 326 330 332 336 339 347 351 352 380 386 401 404 407 410 412 413 419 434 440 443 445 463 470 475 478 484 502 508 513 516 517 518 540 551 561 567 570 571 585 586 603 607 609 610 614 616 617 631 646 656 667 678 679 680 681 689 703 704 706 716 717 718 724 727 732 734 740 743 754 757 762 765 770 771 772 774 781 786 802 803 804 810 813 814 828 838 839 843 845 848 854 856 857 859 860 862 863 864 865 878 904 908 910 912 914 917 919 929 934 937 941 947 954 959 973 978 980 984 989',
  // AL, AR, IL, IA, KS (east), LA, MN, MS, MO, NE (east), OK, TN (middle and west), TX (all but
  // El Paso), WI.
  'America/Chicago':
    '205 210 214 217 218 224 225 228 251 254 256 262 274 281 309 312 314 316 318 319 320 325 327 331 334 337 346 361 402 405 409 414 417 430 432 447 464 469 479 501 504 507 512 515 531 534 539 557 563 572 573 580 601 608 612 615 618 629 630 636 641 651 659 660 662 682 708 712 713 715 726 730 731 737 763 769 773 779 806 815 816 817 830 832 847 870 872 901 903 913 918 920 931 936 938 940 945 952 956 972 979 985',
  // CO, MT, NM, UT, WY, and El Paso (915).
  'America/Denver': '303 307 385 406 435 505 575 719 720 801 915 970',
  // Arizona outside the Navajo Nation keeps standard time all year.
  'America/Phoenix': '480 520 602 623',
  // CA, NV (Las Vegas), OR (west), WA.
  'America/Los_Angeles':
    '206 209 213 253 279 310 323 341 350 360 408 415 424 425 442 503 509 510 530 559 562 564 619 626 628 650 657 661 669 702 707 714 725 747 760 805 818 820 831 840 858 909 916 925 949 951 971',
  'Pacific/Honolulu': '808',
};

export const US_AREA_CODE_ZONES: ReadonlyMap<string, string> = new Map(
  Object.entries(US_AREA_CODES_BY_ZONE).flatMap(([zone, codes]) =>
    codes.split(' ').map((code) => [code, zone] as const),
  ),
);

/**
 * Area codes that reach more than one zone: ID (208, 986), IN (219, 574, 812, 930), KY (270, 364,
 * 606), NE (308), TN (423), OR (458, 541), FL Panhandle (448, 850), SD (605), KS (620, 785), ND
 * (701), NV (775), MI Upper Peninsula (906), AK with the Aleutians (907), AZ with the Navajo Nation
 * (928).
 */
export const US_AREA_CODES_SPANNING_ZONES: ReadonlySet<string> = new Set(
  '208 219 270 308 364 423 448 458 541 574 605 606 620 701 775 785 812 850 906 907 928 930 986'.split(
    ' ',
  ),
);

export type UsZoneSource = 'area_code' | 'territory' | 'spans_zones' | 'unknown_area_code';

export interface UsDestination {
  kind: 'us';
  areaCode: string;
  territory: UsTerritory | null;
  /** The area code's zone, or null when it spans zones or is not listed. */
  zone: string | null;
  zoneSource: UsZoneSource;
}

export type NanpDestination =
  | { kind: 'not_nanp' }
  /** Canada or a Caribbean country: +1, but not the US (ISO 3166-1 alpha-2). */
  | { kind: 'other_country'; country: string }
  | UsDestination;

const NANP_E164 = /^\+1([2-9]\d{2})[2-9]\d{6}$/;

/** Where an E.164 number rings, for the US calling rules. Never throws. */
export function nanpDestination(e164: string): NanpDestination {
  const areaCode = NANP_E164.exec(e164)?.[1];
  if (areaCode === undefined) return { kind: 'not_nanp' };
  const territory = TERRITORY_AREA_CODES.get(areaCode);
  if (territory !== undefined) {
    return {
      kind: 'us',
      areaCode,
      territory,
      zone: US_TERRITORY_ZONES[territory],
      zoneSource: 'territory',
    };
  }
  // Canada and the Caribbean are other countries. A number libphonenumber cannot place is treated
  // as a US number with no known zone: the stricter rules.
  const country = parsePhoneNumberFromString(e164)?.country;
  if (country !== undefined && country !== 'US') return { kind: 'other_country', country };
  const zone = US_AREA_CODE_ZONES.get(areaCode) ?? null;
  if (zone !== null)
    return { kind: 'us', areaCode, territory: null, zone, zoneSource: 'area_code' };
  return {
    kind: 'us',
    areaCode,
    territory: null,
    zone: null,
    zoneSource: US_AREA_CODES_SPANNING_ZONES.has(areaCode) ? 'spans_zones' : 'unknown_area_code',
  };
}

/**
 * 8 a.m. to 8 p.m. at the recipient: Florida 501.616(6), Oklahoma 775C.4 and Maryland 14-4502(c).
 * Stricter than the federal 8 a.m. to 9 p.m. (47 CFR 64.1200(c)(1)), so it is used for every state.
 */
export const US_CALL_WINDOW = { startMinute: 8 * 60, endMinute: 20 * 60 } as const;

/** With no known zone: 2 p.m. to 8 p.m. Eastern, which is 8 a.m. or later in Hawaii all year. */
export const US_CONSERVATIVE_WINDOW = {
  zone: 'America/New_York',
  startMinute: 14 * 60,
  endMinute: 20 * 60,
} as const;

/** At most 3 outbound calls to one number in any rolling 24 hours (the same three statutes). */
export const US_DAILY_CALL_CAP = 3;
export const US_CALL_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The IANA zones of the 50 states and DC (the US rows of the tz database's zone.tab). */
export const US_STATE_TIME_ZONES: ReadonlySet<string> = new Set([
  'America/New_York',
  'America/Detroit',
  'America/Kentucky/Louisville',
  'America/Kentucky/Monticello',
  'America/Indiana/Indianapolis',
  'America/Indiana/Vincennes',
  'America/Indiana/Winamac',
  'America/Indiana/Marengo',
  'America/Indiana/Petersburg',
  'America/Indiana/Vevay',
  'America/Chicago',
  'America/Indiana/Tell_City',
  'America/Indiana/Knox',
  'America/Menominee',
  'America/North_Dakota/Center',
  'America/North_Dakota/New_Salem',
  'America/North_Dakota/Beulah',
  'America/Denver',
  'America/Boise',
  'America/Phoenix',
  'America/Los_Angeles',
  'America/Anchorage',
  'America/Juneau',
  'America/Sitka',
  'America/Metlakatla',
  'America/Yakutat',
  'America/Nome',
  'America/Adak',
  'Pacific/Honolulu',
]);

/** Where the window's zone came from: the area code, the territory, or nowhere (conservative). */
export type RecipientZoneSource = 'area_code' | 'territory' | 'conservative';

/**
 * The contact's stored zone when it is consistent with the number: a state zone for a state
 * number, the territory's own zone for a territory number. Anything else is ignored: the Desk fills
 * a new contact's zone with the seller's own, and a rep can edit it.
 */
export function contactZoneFor(stored: string | null, destination: UsDestination): string | null {
  if (stored === null) return null;
  const zone = canonicalTimeZone(stored);
  if (destination.territory !== null) {
    return zone === US_TERRITORY_ZONES[destination.territory] ? zone : null;
  }
  return US_STATE_TIME_ZONES.has(zone) ? zone : null;
}

export interface UsWindowCheck {
  open: boolean;
  /** The area code's zone, or New York for the conservative window. */
  zone: string;
  zoneSource: RecipientZoneSource;
  /** The wall clock in `zone` now, as `8:05 p.m.`. */
  localTime: string;
  windowStart: string;
  windowEnd: string;
  /** The contact's zone that narrows the window, or null when there is none to use. */
  contactZone: string | null;
  contactLocalTime: string | null;
  /** Which window keeps the call out now; null while both are open. */
  closedBy: 'area_code' | 'contact' | null;
  /** When every window is next open; null while open, or when no shared opening turns up. */
  opensAt: Date | null;
}

/**
 * The calling window for a US call at `at`: 8 a.m. to 8 p.m. in the area code's zone, or 2 p.m. to
 * 8 p.m. Eastern when the area code spans zones or is not listed. A contact zone consistent with the
 * number can only narrow it: the call must also be inside 8 a.m. to 8 p.m. there.
 */
export function usCallingWindow(input: {
  at: Date;
  contactZone: string | null;
  destination: UsDestination;
}): UsWindowCheck {
  const { at, destination } = input;
  const known = destination.zone !== null;
  const base: ZoneWindow = known
    ? { zone: destination.zone as string, ...US_CALL_WINDOW }
    : { ...US_CONSERVATIVE_WINDOW };
  const zoneSource: RecipientZoneSource = !known
    ? 'conservative'
    : destination.zoneSource === 'territory'
      ? 'territory'
      : 'area_code';
  const contactZone = contactZoneFor(input.contactZone, destination);
  const contact: ZoneWindow | null =
    contactZone === null ? null : { zone: contactZone, ...US_CALL_WINDOW };
  const here = checkWindow(at, base.zone, base.startMinute, base.endMinute);
  const there =
    contact === null ? null : checkWindow(at, contact.zone, contact.startMinute, contact.endMinute);
  const both = checkWindows(at, contact === null ? [base] : [base, contact]);
  return {
    open: both.open,
    zone: base.zone,
    zoneSource,
    localTime: clockLabel(here.local.minuteOfDay),
    windowStart: clockLabel(base.startMinute),
    windowEnd: clockLabel(base.endMinute),
    contactZone,
    contactLocalTime: there === null ? null : clockLabel(there.local.minuteOfDay),
    closedBy: !here.open ? 'area_code' : there !== null && !there.open ? 'contact' : null,
    opensAt: both.opensAt,
  };
}

/**
 * When the next call to a number is allowed, from the times of its calls in the last 24 hours,
 * newest first: null while fewer than 3, else 24 hours after the third newest.
 */
export function usCallCapRetryAt(recentNewestFirst: readonly Date[]): Date | null {
  const third = recentNewestFirst[US_DAILY_CALL_CAP - 1];
  return third === undefined ? null : new Date(third.getTime() + US_CALL_CAP_WINDOW_MS);
}
