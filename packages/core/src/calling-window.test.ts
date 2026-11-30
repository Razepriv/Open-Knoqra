import { describe, expect, it } from 'vitest';
import {
  checkWindow,
  checkWindows,
  clockLabel,
  localClock,
  zonedInstant,
  zoneOffsetMinutes,
} from './calling-window';

const at = (iso: string) => new Date(iso);
const EIGHT_AM = 8 * 60;
const EIGHT_PM = 20 * 60;

describe('localClock', () => {
  it('reads the wall clock in a zone', () => {
    expect(localClock(at('2026-11-21T01:05:30Z'), 'America/New_York')).toEqual({
      year: 2026,
      month: 11,
      day: 20,
      hour: 20,
      minute: 5,
      second: 30,
      minuteOfDay: 1205,
    });
  });

  it('throws for a zone the runtime does not know', () => {
    expect(() => localClock(at('2026-11-21T00:00:00Z'), 'Mars/Base')).toThrow(RangeError);
  });
});

describe('zoneOffsetMinutes', () => {
  it.each([
    ['2026-01-15T12:00:00Z', 'America/New_York', -300],
    ['2026-07-15T12:00:00Z', 'America/New_York', -240],
    ['2026-07-15T12:00:00Z', 'America/Phoenix', -420],
    ['2026-07-15T12:00:00Z', 'Pacific/Honolulu', -600],
    ['2026-07-15T12:00:00Z', 'Pacific/Guam', 600],
    ['2026-07-15T12:00:00Z', 'Pacific/Pago_Pago', -660],
  ])('%s in %s is %d minutes', (iso, zone, minutes) => {
    expect(zoneOffsetMinutes(at(iso), zone)).toBe(minutes);
  });
});

describe('zonedInstant', () => {
  it('finds the instant of a local time, across both daylight-saving changes', () => {
    const eightAm = (month: number, day: number) =>
      zonedInstant({ year: 2026, month, day }, EIGHT_AM, 'America/New_York').toISOString();
    expect(eightAm(11, 21)).toBe('2026-11-21T13:00:00.000Z');
    // 8 March 2026: clocks went forward at 2 a.m. that morning.
    expect(eightAm(3, 8)).toBe('2026-03-08T12:00:00.000Z');
    // 1 November 2026: clocks went back at 2 a.m. that morning.
    expect(eightAm(11, 1)).toBe('2026-11-01T13:00:00.000Z');
  });
});

describe('checkWindow', () => {
  it('is open from the start minute up to, not including, the end minute', () => {
    const open = (iso: string) => checkWindow(at(iso), 'America/New_York', EIGHT_AM, EIGHT_PM).open;
    expect(open('2026-11-21T13:00:00Z')).toBe(true);
    expect(open('2026-11-22T00:59:59Z')).toBe(true);
    expect(open('2026-11-22T01:00:00Z')).toBe(false);
  });

  it('opens later the same day before the start', () => {
    const check = checkWindow(at('2026-11-21T12:30:00Z'), 'America/New_York', EIGHT_AM, EIGHT_PM);
    expect(check.open).toBe(false);
    expect(check.opensAt?.toISOString()).toBe('2026-11-21T13:00:00.000Z');
  });

  it('opens the next local day after the end, across a month end', () => {
    const check = checkWindow(at('2026-12-01T01:05:00Z'), 'America/New_York', EIGHT_AM, EIGHT_PM);
    expect(check.local).toMatchObject({ month: 11, day: 30, hour: 20, minute: 5 });
    expect(check.opensAt?.toISOString()).toBe('2026-12-01T13:00:00.000Z');
  });
});

describe('checkWindows', () => {
  const newYork = { zone: 'America/New_York', startMinute: EIGHT_AM, endMinute: EIGHT_PM };
  const honolulu = { zone: 'Pacific/Honolulu', startMinute: EIGHT_AM, endMinute: EIGHT_PM };

  it('is open only where every window is open', () => {
    // 1:30 p.m. in New York, 8:30 a.m. in Honolulu.
    expect(checkWindows(at('2026-11-21T18:30:00Z'), [newYork, honolulu])).toEqual({
      open: true,
      opensAt: null,
    });
  });

  it('opens when the last window opens', () => {
    // 10 a.m. in New York, 5 a.m. in Honolulu: both are open from 8 a.m. Honolulu (1 p.m. New York).
    expect(
      checkWindows(at('2026-11-21T15:00:00Z'), [newYork, honolulu]).opensAt?.toISOString(),
    ).toBe('2026-11-21T18:00:00.000Z');
  });

  it('opens the next day when the first window has closed', () => {
    // 8:30 p.m. in New York: New York opens at 8 a.m., Honolulu is then still closed until 1 p.m.
    expect(
      checkWindows(at('2026-11-22T01:30:00Z'), [newYork, honolulu]).opensAt?.toISOString(),
    ).toBe('2026-11-22T18:00:00.000Z');
  });
});

describe('clockLabel', () => {
  it.each([
    [0, '12:00 a.m.'],
    [480, '8:00 a.m.'],
    [725, '12:05 p.m.'],
    [1205, '8:05 p.m.'],
    [1439, '11:59 p.m.'],
  ])('says minute %d as %s', (minute, label) => {
    expect(clockLabel(minute)).toBe(label);
  });
});
