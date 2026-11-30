import { describe, expect, it } from 'vitest';
import { localClock } from './calling-window';
import { isValidTimeZone } from './timezone';
import {
  nanpDestination,
  US_AREA_CODE_ZONES,
  US_AREA_CODES_BY_ZONE,
  US_AREA_CODES_SPANNING_ZONES,
  US_CONSERVATIVE_WINDOW,
  US_STATE_TIME_ZONES,
  US_TERRITORY_ZONES,
  type UsDestination,
  usCallCapRetryAt,
  usCallingWindow,
} from './us-calling';

describe('nanpDestination', () => {
  it.each([
    ['+12125550123', '212', 'America/New_York'],
    ['+13125550123', '312', 'America/Chicago'],
    ['+13035550123', '303', 'America/Denver'],
    ['+19155550123', '915', 'America/Denver'],
    ['+16025550123', '602', 'America/Phoenix'],
    ['+12135550123', '213', 'America/Los_Angeles'],
    ['+18085550123', '808', 'Pacific/Honolulu'],
  ])('places %s in its area code zone', (e164, areaCode, zone) => {
    expect(nanpDestination(e164)).toEqual({
      kind: 'us',
      areaCode,
      territory: null,
      zone,
      zoneSource: 'area_code',
    });
  });

  it.each([
    ['+17875550123', 'PR', 'America/Puerto_Rico'],
    ['+19395550123', 'PR', 'America/Puerto_Rico'],
    ['+13405550123', 'VI', 'America/St_Thomas'],
    ['+16715550123', 'GU', 'Pacific/Guam'],
    ['+16705550123', 'MP', 'Pacific/Saipan'],
    ['+16845550123', 'AS', 'Pacific/Pago_Pago'],
  ])('treats %s as a US territory with its own zone', (e164, territory, zone) => {
    expect(nanpDestination(e164)).toMatchObject({
      kind: 'us',
      territory,
      zone,
      zoneSource: 'territory',
    });
  });

  it.each(['+18505550123', '+19075550123', '+19285550123', '+16055550123'])(
    'gives %s, whose area code spans zones, no zone',
    (e164) => {
      expect(nanpDestination(e164)).toMatchObject({
        kind: 'us',
        zone: null,
        zoneSource: 'spans_zones',
      });
    },
  );

  it('gives a US toll-free number no zone', () => {
    expect(nanpDestination('+18005550123')).toEqual({
      kind: 'us',
      areaCode: '800',
      territory: null,
      zone: null,
      zoneSource: 'unknown_area_code',
    });
  });

  it.each([
    ['+14165550123', 'CA'],
    ['+16045550123', 'CA'],
    ['+18765550123', 'JM'],
    ['+12685550123', 'AG'],
    ['+18295550123', 'DO'],
  ])('flags %s as another country (%s), not the US', (e164, country) => {
    expect(nanpDestination(e164)).toEqual({ kind: 'other_country', country });
  });

  it.each(['+447700900123', '+919876543210', '+1202555012', 'not a number'])(
    'says %j is not a +1 number',
    (value) => {
      expect(nanpDestination(value)).toEqual({ kind: 'not_nanp' });
    },
  );
});

describe('the area code table', () => {
  it('names only zones the runtime knows', () => {
    const zones = new Set([...US_AREA_CODE_ZONES.values(), ...Object.values(US_TERRITORY_ZONES)]);
    for (const zone of zones) expect(isValidTimeZone(zone)).toBe(true);
  });

  it('lists each area code once, never both in a zone and as spanning zones', () => {
    const listed = Object.values(US_AREA_CODES_BY_ZONE).flatMap((codes) => codes.split(' '));
    expect(listed).toHaveLength(US_AREA_CODE_ZONES.size);
    for (const code of US_AREA_CODES_SPANNING_ZONES)
      expect(US_AREA_CODE_ZONES.has(code)).toBe(false);
    for (const code of [...listed, ...US_AREA_CODES_SPANNING_ZONES]) {
      expect(code).toMatch(/^[2-9]\d{2}$/);
    }
  });
});

const us = (e164: string) => nanpDestination(e164) as UsDestination;
const NEW_YORK = us('+12125550123');
const check = (iso: string, contactZone: string | null, destination = NEW_YORK) =>
  usCallingWindow({ at: new Date(iso), contactZone, destination });

describe('usCallingWindow', () => {
  it('refuses 8:05 p.m. at the recipient and says when 8 a.m. comes', () => {
    expect(check('2026-11-21T01:05:00Z', null)).toEqual({
      open: false,
      zone: 'America/New_York',
      zoneSource: 'area_code',
      localTime: '8:05 p.m.',
      windowStart: '8:00 a.m.',
      windowEnd: '8:00 p.m.',
      contactZone: null,
      contactLocalTime: null,
      closedBy: 'area_code',
      opensAt: new Date('2026-11-21T13:00:00.000Z'),
    });
  });

  it("ignores a contact zone outside the US, such as the seller's own", () => {
    // 10 p.m. in New York is 8:30 a.m. in Kolkata: still refused.
    expect(check('2026-11-22T03:00:00Z', 'Asia/Kolkata')).toMatchObject({
      open: false,
      contactZone: null,
      closedBy: 'area_code',
    });
    // Noon in New York is 10:30 p.m. in Kolkata: still allowed.
    expect(check('2026-11-21T17:00:00Z', 'Asia/Kolkata').open).toBe(true);
  });

  it('lets a Los Angeles contact zone on a 212 number narrow the window', () => {
    // 8:30 a.m. in New York is 5:30 a.m. in Los Angeles.
    expect(check('2026-11-21T13:30:00Z', 'America/Los_Angeles')).toMatchObject({
      open: false,
      contactZone: 'America/Los_Angeles',
      contactLocalTime: '5:30 a.m.',
      closedBy: 'contact',
      opensAt: new Date('2026-11-21T16:00:00.000Z'),
    });
  });

  it('gives 1 p.m. to 8 p.m. Eastern in winter for a 212 number with a Honolulu contact zone', () => {
    expect(check('2026-11-21T15:00:00Z', 'Pacific/Honolulu')).toMatchObject({
      open: false,
      closedBy: 'contact',
      opensAt: new Date('2026-11-21T18:00:00.000Z'),
    });
    expect(check('2026-11-21T18:00:00Z', 'Pacific/Honolulu').open).toBe(true);
    expect(check('2026-11-22T00:59:00Z', 'Pacific/Honolulu').open).toBe(true);
    expect(check('2026-11-22T01:00:00Z', 'Pacific/Honolulu')).toMatchObject({
      open: false,
      closedBy: 'area_code',
    });
  });

  it('never lets a contact zone widen the window', () => {
    // Noon Eastern on an 850 number: the conservative window still opens at 2 p.m.
    expect(check('2026-11-21T17:00:00Z', 'America/Chicago', us('+18505550123'))).toMatchObject({
      open: false,
      zoneSource: 'conservative',
      contactZone: 'America/Chicago',
      closedBy: 'area_code',
      opensAt: new Date('2026-11-21T19:00:00.000Z'),
    });
  });

  it('uses only zones consistent with the number, and maps legacy names', () => {
    const noon = '2026-11-21T17:00:00Z';
    expect(check(noon, 'Pacific/Guam').contactZone).toBeNull();
    expect(check(noon, 'America/Toronto').contactZone).toBeNull();
    expect(check(noon, 'America/Indianapolis').contactZone).toBe('America/Indiana/Indianapolis');
    expect(check(noon, 'America/New_York', us('+16715550123')).contactZone).toBeNull();
  });

  it('uses 2 p.m. to 8 p.m. Eastern when the zone is not known', () => {
    const spans = us('+18505550123');
    expect(check('2026-11-21T18:30:00Z', null, spans)).toMatchObject({
      open: false,
      zone: 'America/New_York',
      zoneSource: 'conservative',
      localTime: '1:30 p.m.',
      windowStart: '2:00 p.m.',
      windowEnd: '8:00 p.m.',
      opensAt: new Date('2026-11-21T19:00:00.000Z'),
    });
    expect(check('2026-11-21T19:00:00Z', null, spans).open).toBe(true);
  });

  it('keeps the conservative window at 8 a.m. or later in Hawaii, winter and summer', () => {
    for (const iso of ['2026-01-15T19:00:00Z', '2026-07-15T18:00:00Z']) {
      expect(localClock(new Date(iso), 'America/New_York').minuteOfDay).toBe(
        US_CONSERVATIVE_WINDOW.startMinute,
      );
      expect(localClock(new Date(iso), 'Pacific/Honolulu').hour).toBeGreaterThanOrEqual(8);
    }
  });

  it("uses a territory's own zone", () => {
    const guam = us('+16715550123');
    expect(check('2026-11-21T09:30:00Z', null, guam)).toMatchObject({
      open: true,
      zoneSource: 'territory',
      localTime: '7:30 p.m.',
    });
    expect(check('2026-11-21T10:00:00Z', null, guam).opensAt).toEqual(
      new Date('2026-11-21T22:00:00.000Z'),
    );
  });

  it('knows every US state zone it accepts', () => {
    expect(US_STATE_TIME_ZONES.size).toBe(29);
    for (const zone of US_STATE_TIME_ZONES) expect(isValidTimeZone(zone)).toBe(true);
  });
});

describe('usCallCapRetryAt', () => {
  it('allows another call while fewer than 3 were placed', () => {
    expect(usCallCapRetryAt([])).toBeNull();
    expect(usCallCapRetryAt([new Date(), new Date()])).toBeNull();
  });

  it('allows the next call 24 hours after the third newest', () => {
    const calls = [
      '2026-11-21T12:00:00Z',
      '2026-11-21T09:00:00Z',
      '2026-11-21T08:00:00Z',
      '2026-11-20T20:00:00Z',
    ].map((iso) => new Date(iso));
    expect(usCallCapRetryAt(calls)).toEqual(new Date('2026-11-22T08:00:00.000Z'));
  });
});
