/**
 * Wall-clock math for calling windows, with no time zone library: the runtime's Intl data (ICU in
 * Workers, browsers and Node) gives the wall clock in a zone at an instant. Pure, no I/O.
 */

/** The wall clock in a zone at one instant. `month` is 1 to 12. */
export interface LocalClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Minutes since local midnight, 0 to 1439. */
  minuteOfDay: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  const cached = formatters.get(zone);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  formatters.set(zone, created);
  return created;
}

/** The wall clock in `zone` at `at`. Throws a RangeError for a zone the runtime does not know. */
export function localClock(at: Date, zone: string): LocalClock {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
  for (const part of formatterFor(zone).formatToParts(at)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  // Some engines print midnight as 24 even with h23.
  const hour = (parts.hour ?? 0) % 24;
  const minute = parts.minute ?? 0;
  return {
    year: parts.year ?? 0,
    month: parts.month ?? 0,
    day: parts.day ?? 0,
    hour,
    minute,
    second: parts.second ?? 0,
    minuteOfDay: hour * 60 + minute,
  };
}

/** The zone's offset from UTC at `at`, in minutes: -300 for New York in winter. */
export function zoneOffsetMinutes(at: Date, zone: string): number {
  const c = localClock(at, zone);
  const wall = Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second);
  return Math.round((wall - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

/**
 * The instant the wall clock in `zone` reads `minuteOfDay` on a local date. Two passes settle a
 * day whose offset changes; 8 a.m. and 2 p.m. are never inside a daylight-saving gap in US zones
 * (the change happens at 2 a.m.).
 */
export function zonedInstant(
  date: { year: number; month: number; day: number },
  minuteOfDay: number,
  zone: string,
): Date {
  const wall = Date.UTC(
    date.year,
    date.month - 1,
    date.day,
    Math.floor(minuteOfDay / 60),
    minuteOfDay % 60,
  );
  const first = wall - zoneOffsetMinutes(new Date(wall), zone) * 60_000;
  return new Date(wall - zoneOffsetMinutes(new Date(first), zone) * 60_000);
}

export interface WindowCheck {
  open: boolean;
  /** The wall clock in the zone at the instant checked. */
  local: LocalClock;
  /** When the window next opens; null while it is open. */
  opensAt: Date | null;
}

/** Whether `at` falls inside [startMinute, endMinute) of the local day in `zone`. */
export function checkWindow(
  at: Date,
  zone: string,
  startMinute: number,
  endMinute: number,
): WindowCheck {
  const local = localClock(at, zone);
  if (local.minuteOfDay >= startMinute && local.minuteOfDay < endMinute) {
    return { open: true, local, opensAt: null };
  }
  if (local.minuteOfDay < startMinute) {
    return { open: false, local, opensAt: zonedInstant(local, startMinute, zone) };
  }
  const next = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  const tomorrow = {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
  return { open: false, local, opensAt: zonedInstant(tomorrow, startMinute, zone) };
}

export interface ZoneWindow {
  zone: string;
  startMinute: number;
  endMinute: number;
}

/**
 * Whether `at` is inside every window, and when all of them are next open together: jump to the
 * next opening of whichever window is closed until none is. Each window is daily, so a few rounds
 * settle; null when no shared opening turns up.
 */
export function checkWindows(
  at: Date,
  windows: readonly ZoneWindow[],
): { open: boolean; opensAt: Date | null } {
  let candidate = at;
  for (let round = 0; round < 8; round += 1) {
    let moved = false;
    for (const window of windows) {
      const check = checkWindow(candidate, window.zone, window.startMinute, window.endMinute);
      if (!check.open && check.opensAt !== null) {
        candidate = check.opensAt;
        moved = true;
      }
    }
    if (!moved) {
      return candidate === at ? { open: true, opensAt: null } : { open: false, opensAt: candidate };
    }
  }
  return { open: false, opensAt: null };
}

/** `8:05 p.m.`: how the Desk and the app say a time of day. */
export function clockLabel(minuteOfDay: number): string {
  const hour = Math.floor(minuteOfDay / 60) % 24;
  const minute = minuteOfDay % 60;
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'a.m.' : 'p.m.'}`;
}
