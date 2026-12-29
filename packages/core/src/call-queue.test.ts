import { describe, expect, it } from 'vitest';
import { type QueueCandidate, rankCallCandidates } from './call-queue';

// 2026-12-22 15:00 UTC: 10:00 in New York, 20:30 in Kolkata, 02:00 (next day) in Sydney.
const NOW = new Date('2026-12-22T15:00:00Z');
const hours = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

function candidate(over: Partial<QueueCandidate> & { contactId: string }): QueueCandidate {
  return {
    displayName: over.contactId,
    company: null,
    phoneE164: '+12025550123',
    timezone: 'America/New_York',
    tags: [],
    createdAt: hours(24 * 30),
    consent: 'granted',
    dueTask: null,
    attempts30d: 0,
    lastCall: null,
    everWrongNumber: false,
    ...over,
  };
}

const rank = (list: QueueCandidate[], options = {}) =>
  rankCallCandidates(list, { now: NOW, ...options });

describe('rankCallCandidates', () => {
  it('puts an overdue task first, then a task due soon, then new leads, then older contacts', () => {
    const { items } = rank([
      candidate({ contactId: 'old', lastCall: { at: hours(24 * 10), outcome: 'connected' } }),
      candidate({ contactId: 'new', createdAt: hours(2) }),
      candidate({
        contactId: 'soon',
        dueTask: { id: 'tk_1', title: 'Quote', dueAt: new Date(NOW.getTime() + 3_600_000) },
        lastCall: { at: hours(24 * 10), outcome: 'connected' },
      }),
      candidate({
        contactId: 'late',
        dueTask: { id: 'tk_2', title: 'Send contract', dueAt: hours(24 * 3) },
      }),
    ]);
    expect(items.map((i) => i.contactId)).toEqual(['late', 'soon', 'new', 'old']);
    expect(items[0]?.reasons[0]).toBe('Overdue task: Send contract');
    expect(items[0]?.priority).toBe('now');
  });

  it('never queues a contact who said stop or whose number was wrong', () => {
    const result = rank([
      candidate({ contactId: 'a', consent: 'do_not_contact' }),
      candidate({ contactId: 'b', consent: 'opted_out' }),
      candidate({ contactId: 'c', consent: 'revoked' }),
      candidate({ contactId: 'd', everWrongNumber: true }),
      candidate({ contactId: 'e', lastCall: { at: hours(100), outcome: 'wrong_number' } }),
      candidate({ contactId: 'ok' }),
    ]);
    expect(result.items.map((i) => i.contactId)).toEqual(['ok']);
    expect(result.left).toMatchObject({ noConsent: 3, wrongNumber: 2 });
  });

  it('leaves a contact alone during the cooldown after a call, unless a task is due', () => {
    const result = rank([
      candidate({
        contactId: 'recent-no-answer',
        lastCall: { at: hours(1), outcome: 'no_answer' },
      }),
      candidate({ contactId: 'retry', lastCall: { at: hours(5), outcome: 'no_answer' } }),
      candidate({ contactId: 'recent-vm', lastCall: { at: hours(10), outcome: 'voicemail' } }),
      candidate({
        contactId: 'task-wins',
        lastCall: { at: hours(1), outcome: 'connected' },
        dueTask: { id: 'tk_1', title: 'Call back', dueAt: hours(1) },
      }),
    ]);
    expect(result.items.map((i) => i.contactId).sort()).toEqual(['retry', 'task-wins']);
    expect(result.left.coolingDown).toBe(2);
  });

  it('keeps contacts outside calling hours out, or last when asked', () => {
    const list = [
      candidate({ contactId: 'sydney', timezone: 'Australia/Sydney', createdAt: hours(1) }),
      candidate({ contactId: 'ny' }),
    ];
    const hidden = rank(list);
    expect(hidden.items.map((i) => i.contactId)).toEqual(['ny']);
    expect(hidden.left.closedHours).toBe(1);

    const shown = rank(list, { includeClosed: true });
    expect(shown.items.map((i) => i.contactId)).toEqual(['ny', 'sydney']);
    const sydney = shown.items[1];
    expect(sydney?.callableNow).toBe(false);
    expect(sydney?.opensAt).toBeInstanceOf(Date);
  });

  it('treats an unknown zone as callable and uses the fallback zone when given', () => {
    expect(rank([candidate({ contactId: 'x', timezone: null })]).items).toHaveLength(1);
    const closed = rank([candidate({ contactId: 'x', timezone: null })], {
      fallbackZone: 'Australia/Sydney',
    });
    expect(closed.items).toHaveLength(0);
  });

  it('flags missing consent and pushes down contacts called many times', () => {
    const { items } = rank([
      candidate({ contactId: 'unknown', consent: undefined }),
      candidate({
        contactId: 'tried',
        attempts30d: 7,
        lastCall: { at: hours(24 * 3), outcome: 'no_answer' },
      }),
    ]);
    const unknown = items.find((i) => i.contactId === 'unknown');
    expect(unknown?.needsReview).toBe(true);
    const tried = items.find((i) => i.contactId === 'tried');
    expect(tried?.reasons.at(-1)).toContain('7 calls in 30 days');
    expect(tried?.score).toBeLessThan(0);
  });

  it('does not lose a contact whose last call has no logged outcome', () => {
    const { items } = rank([
      candidate({ contactId: 'x', lastCall: { at: hours(48), outcome: null } }),
    ]);
    expect(items.map((i) => i.contactId)).toEqual(['x']);
    expect(items[0]?.reasons[0]).toBe('Called before, no outcome logged');
  });

  it('is deterministic and honors the limit', () => {
    const list = ['c', 'a', 'b'].map((id) => candidate({ contactId: id }));
    const one = rank(list, { limit: 2 });
    expect(one.items.map((i) => i.contactId)).toEqual(['a', 'b']);
    expect(rank([...list].reverse(), { limit: 2 }).items).toEqual(one.items);
  });
});
