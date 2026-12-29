import { describe, expect, it } from 'vitest';
import { type Call, directionFor, isMissedCall, recentStateCopy } from './calls';
import { missedSince } from './missed-calls';

const call = (patch: Partial<Call>): Call =>
  ({
    id: 'c',
    direction: 'inbound',
    state: 'no_answer',
    answeredAt: null,
    createdAt: '2026-12-09T10:00:00.000Z',
    billableSeconds: null,
    ...patch,
  }) as Call;

describe('Missed calls', () => {
  it('is an inbound call with no answer time in a final state', () => {
    expect(isMissedCall(call({}))).toBe(true);
    expect(isMissedCall(call({ state: 'canceled' }))).toBe(true);
    expect(isMissedCall(call({ state: 'failed' }))).toBe(true);
  });

  it('is not an answered call, an outbound call, or one still ringing', () => {
    expect(isMissedCall(call({ answeredAt: '2026-12-09T10:00:05.000Z', state: 'completed' }))).toBe(
      false,
    );
    expect(isMissedCall(call({ direction: 'outbound' }))).toBe(false);
    expect(isMissedCall(call({ state: 'ringing' }))).toBe(false);
  });

  it('reads Missed in the row', () => {
    expect(recentStateCopy(call({}))).toBe('Missed');
    expect(recentStateCopy(call({ direction: 'outbound' }))).toBe('No answer');
  });

  it('asks the server for the inbound list to fill the Missed chip', () => {
    expect(directionFor('missed')).toBe('inbound');
    expect(directionFor('all')).toBe('all');
    expect(directionFor('outbound')).toBe('outbound');
  });
});

describe('the missed count on the Calls nav item', () => {
  const calls = [
    call({ id: 'a', createdAt: '2026-12-09T10:00:00.000Z' }),
    call({ id: 'b', createdAt: '2026-12-09T11:00:00.000Z' }),
    call({ id: 'c', createdAt: '2026-12-09T12:00:00.000Z', direction: 'outbound' }),
  ];

  it('counts missed calls since Calls was last viewed', () => {
    expect(missedSince(calls, Date.parse('2026-12-09T09:00:00.000Z'))).toBe(2);
    expect(missedSince(calls, Date.parse('2026-12-09T10:30:00.000Z'))).toBe(1);
  });

  it('is zero once everything has been seen', () => {
    expect(missedSince(calls, Date.parse('2026-12-09T13:00:00.000Z'))).toBe(0);
  });
});
