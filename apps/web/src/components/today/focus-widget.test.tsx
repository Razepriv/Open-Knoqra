// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TodayPrefs, TodaySummary } from '../../lib/today';

const today = vi.hoisted(() => ({
  prefs: { data: undefined as TodayPrefs | undefined },
  step: vi.fn(),
}));

vi.mock('../../lib/today', () => ({
  useTodaySummary: () => ({
    data: {
      goal: { target: 6, done: 2 },
      todayByKind: { calls: 1, messages: 1, notes: 0, tasksDone: 0 },
      dueToday: 0,
      overdue: 0,
    } as Partial<TodaySummary>,
    isError: false,
  }),
  useTodayPrefs: () => today.prefs,
  useStepDailyGoal: () => today.step,
}));
vi.mock('../../lib/use-online', () => ({ useOnline: () => true }));
// The reveal animation measures layout, which jsdom does not have.
vi.mock('@knoqra/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));

import { FocusWidget } from './focus-widget';

const controls = {
  editing: false,
  canMoveEarlier: false,
  canMoveLater: false,
  onMove: () => {},
  onHide: () => {},
  onSwap: () => {},
};

afterEach(() => {
  cleanup();
  today.prefs = { data: undefined };
});

describe('FocusWidget', () => {
  it('offers the goal stepper only once the saved layout has loaded', () => {
    // A failed layout read leaves nothing in the cache to build a step on: two quick presses
    // would both send the summary's goal plus one.
    render(<FocusWidget controls={controls} notify={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Raise daily goal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Lower daily goal' })).toBeNull();
    // The ring still shows the summary's goal.
    expect(screen.getByText('2 outcomes logged')).toBeTruthy();
  });

  it('steps the saved goal', () => {
    today.prefs = {
      data: { dailyGoal: 9, widgetOrder: ['focus', 'streak', 'next', 'otto'], hiddenWidgets: [] },
    };
    render(<FocusWidget controls={controls} notify={() => {}} />);
    expect(screen.getByText('GOAL 9')).toBeTruthy();
    screen.getByRole('button', { name: 'Raise daily goal' }).click();
    expect(today.step).toHaveBeenCalledWith(1);
  });
});
