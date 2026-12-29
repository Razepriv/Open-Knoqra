import { describe, expect, it } from 'vitest';
import { isSenderId, normalizePhone, parseSenderId } from './phone';

const INVALID = { ok: false, error: 'invalid_phone' };

describe('normalizePhone', () => {
  it.each([
    ['(202) 555-0123', '+12025550123'],
    ['+1 202 555 0123', '+12025550123'],
    ['  (202) 555-0123  ', '+12025550123'],
    ['+44 20 7946 0958', '+442079460958'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizePhone(input)).toEqual({ ok: true, value: expected });
  });

  it.each(['', '   ', '12', 'call me', '+1 000', '1'.repeat(300)])('rejects %j', (input) => {
    expect(normalizePhone(input)).toEqual(INVALID);
  });

  it.each([null, undefined, 12025550123, {}])('rejects non-string %j without throwing', (input) => {
    expect(() => normalizePhone(input as never)).not.toThrow();
    expect(normalizePhone(input as never)).toEqual(INVALID);
  });
});

describe('parseSenderId', () => {
  it.each([
    ['22395', '22395'],
    ['78156', '78156'],
    ['  262966 ', '262966'],
    ['+22395', '22395'],
    ['GOOGLE', 'GOOGLE'],
    ['VK-HDFCBK', 'VK-HDFCBK'],
    ['Amazon', 'Amazon'],
    ['M&S Bank', 'M&S Bank'],
  ])('reads %j as the sender %j', (input, expected) => {
    expect(parseSenderId(input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    '',
    '   ',
    '12',
    '+1',
    '123456789',
    'x',
    '!!!',
    '-GOOGLE',
    'GOOGLE\u0000',
    'A'.repeat(17),
    'call me maybe now',
  ])('rejects %j', (input) => {
    expect(parseSenderId(input)).toEqual({ ok: false, error: 'invalid_sender' });
  });

  it.each([null, undefined, 22395, {}])('rejects non-string %j without throwing', (input) => {
    expect(parseSenderId(input as never)).toEqual({ ok: false, error: 'invalid_sender' });
  });
});

describe('isSenderId', () => {
  it('tells a stored sender ID from a stored E.164 number', () => {
    expect(isSenderId('22395')).toBe(true);
    expect(isSenderId('VK-HDFCBK')).toBe(true);
    expect(isSenderId('+12025550123')).toBe(false);
  });
});
