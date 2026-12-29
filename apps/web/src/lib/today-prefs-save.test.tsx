// @vitest-environment jsdom
import { DAILY_GOAL_MAX, DAILY_GOAL_MIN, type TodayWidget } from '@knoqra/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TodayPrefs, TodayPrefsChanges } from './today';

const patch = vi.hoisted(() => vi.fn());

vi.mock('./api', async (importOriginal) => {
  const original = await importOriginal<typeof import('./api')>();
  return { ...original, api: { PATCH: patch } };
});

import { todayPrefsKey, useStepDailyGoal, useUpdateTodayPrefs } from './today';

const START: TodayPrefs = {
  dailyGoal: 6,
  widgetOrder: ['streak', 'next', 'focus', 'otto'],
  hiddenWidgets: [],
};
const FIRST: TodayWidget[] = ['streak', 'next', 'otto', 'focus'];
const SECOND: TodayWidget[] = ['streak', 'otto', 'next', 'focus'];

/**
 * A server that applies each save when its request lands, in the order they land, and answers with
 * the whole layout. The test decides when each request lands, or that it fails.
 */
function fakeServer() {
  let saved: TodayPrefs = { ...START };
  const inFlight: Array<{ changes: TodayPrefsChanges; land: () => void; fail: () => void }> = [];
  patch.mockImplementation(
    (_path: string, { body }: { body: TodayPrefsChanges }) =>
      new Promise((resolve) => {
        inFlight.push({
          changes: body,
          land: () => {
            saved = { ...saved, ...body };
            resolve({ data: { data: { ...saved } }, response: { status: 200 } });
          },
          fail: () =>
            resolve({
              error: { error: { code: 'unavailable', message: 'Try again.' } },
              response: { status: 503 },
            }),
        });
      }),
  );
  return {
    saved: () => saved,
    inFlight,
    /** Lands the newest request in flight first, until none is left. */
    async landNewestFirst() {
      while (inFlight.length > 0) {
        await act(async () => {
          inFlight.pop()?.land();
          await new Promise((r) => setTimeout(r, 20));
        });
      }
    },
  };
}

let client: QueryClient;
beforeEach(() => {
  patch.mockReset();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(todayPrefsKey, START);
});
afterEach(cleanup);

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

function renderSave(onFailed?: () => void) {
  return renderHook(() => useUpdateTodayPrefs({ onFailed }), { wrapper });
}

const onScreen = () => client.getQueryData<TodayPrefs>(todayPrefsKey)?.widgetOrder;

describe('a layout change', () => {
  it('is in the cache as soon as it is made, so a second press builds on it', () => {
    fakeServer();
    const { result } = renderSave();
    act(() => {
      result.current.mutate({ widgetOrder: FIRST });
      // Read inside the same press, before React renders again or any promise settles.
      expect(onScreen()).toEqual(FIRST);
    });
  });
});

describe('two overlapping layout saves', () => {
  it('end on the latest layout, on screen and on the server, when the older answer lands last', async () => {
    const server = fakeServer();
    const { result } = renderSave();
    await act(async () => {
      result.current.mutate({ widgetOrder: FIRST });
      result.current.mutate({ widgetOrder: SECOND });
      await new Promise((r) => setTimeout(r, 20));
    });
    // Both changes show at once, before either save answers; the second request waits its turn.
    expect(onScreen()).toEqual(SECOND);
    expect(patch).toHaveBeenCalledTimes(1);

    await server.landNewestFirst();

    expect(server.saved().widgetOrder).toEqual(SECOND);
    expect(onScreen()).toEqual(SECOND);
    expect(patch).toHaveBeenCalledTimes(2);
  });

  it('keep the later change on screen when the earlier save fails', async () => {
    const server = fakeServer();
    const { result } = renderSave();
    await act(async () => {
      result.current.mutate({ hiddenWidgets: ['next'] });
      result.current.mutate({ widgetOrder: SECOND });
      await new Promise((r) => setTimeout(r, 20));
    });
    // The first save fails while the second waits its turn.
    await act(async () => {
      server.inFlight.shift()?.fail();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onScreen()).toEqual(SECOND);

    await server.landNewestFirst();

    expect(server.saved()).toEqual({ ...START, widgetOrder: SECOND });
    expect(onScreen()).toEqual(SECOND);
  });
});

describe('a chain of saves that ends in a failure', () => {
  /** Settles the oldest request in flight, as the server would answer it. */
  async function settleOldest(server: ReturnType<typeof fakeServer>, how: 'land' | 'fail') {
    await act(async () => {
      server.inFlight.shift()?.[how]();
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  const onScreenPrefs = () => client.getQueryData<TodayPrefs>(todayPrefsKey);

  it('goes back to the layout before the first change when both saves fail', async () => {
    const server = fakeServer();
    const { result } = renderSave();
    await act(async () => {
      result.current.mutate({ hiddenWidgets: ['next'] });
      result.current.mutate({ widgetOrder: SECOND });
      await new Promise((r) => setTimeout(r, 20));
    });
    await settleOldest(server, 'fail');
    await settleOldest(server, 'fail');
    // No read follows here (nothing observes the layout), as when the read after a failure fails too.
    expect(server.saved()).toEqual(START);
    expect(onScreenPrefs()).toEqual(START);
  });

  it('goes back to what the first save stored when only the second fails', async () => {
    const server = fakeServer();
    const { result } = renderSave();
    await act(async () => {
      result.current.mutate({ hiddenWidgets: ['next'] });
      result.current.mutate({ widgetOrder: SECOND });
      await new Promise((r) => setTimeout(r, 20));
    });
    await settleOldest(server, 'land');
    await settleOldest(server, 'fail');
    expect(server.saved()).toEqual({ ...START, hiddenWidgets: ['next'] });
    expect(onScreenPrefs()).toEqual({ ...START, hiddenWidgets: ['next'] });
  });
});

describe('a failed save', () => {
  it('is reported every time, also when it fails while a later save waits', async () => {
    const server = fakeServer();
    const onFailed = vi.fn();
    const { result } = renderSave(onFailed);
    await act(async () => {
      result.current.mutate({ hiddenWidgets: ['next'] });
      result.current.mutate({ widgetOrder: SECOND });
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      server.inFlight.shift()?.fail();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onFailed).toHaveBeenCalledTimes(1);
    await server.landNewestFirst();
    expect(onFailed).toHaveBeenCalledTimes(1);
  });
});

describe('the daily goal stepper', () => {
  function renderStepper(onFailed = vi.fn()) {
    return renderHook(() => useStepDailyGoal({ onFailed }), { wrapper });
  }
  const goalSent = () => patch.mock.calls.map(([, { body }]) => body.dailyGoal);

  it('builds a quick second step on the first, before the screen catches up', async () => {
    const server = fakeServer();
    const { result } = renderStepper();
    act(() => {
      result.current(1);
      result.current(1);
    });
    expect(client.getQueryData<TodayPrefs>(todayPrefsKey)?.dailyGoal).toBe(8);
    await act(async () => {
      server.inFlight.shift()?.land();
      await new Promise((r) => setTimeout(r, 20));
    });
    await server.landNewestFirst();
    expect(goalSent()).toEqual([7, 8]);
    expect(server.saved().dailyGoal).toBe(8);
  });

  it('stops at the limits and saves nothing there', () => {
    fakeServer();
    client.setQueryData(todayPrefsKey, { ...START, dailyGoal: DAILY_GOAL_MAX });
    const { result } = renderStepper();
    act(() => result.current(1));
    expect(patch).not.toHaveBeenCalled();
    client.setQueryData(todayPrefsKey, { ...START, dailyGoal: DAILY_GOAL_MIN });
    act(() => result.current(-1));
    expect(patch).not.toHaveBeenCalled();
  });

  it('saves nothing before the saved layout has loaded', () => {
    fakeServer();
    client.removeQueries({ queryKey: todayPrefsKey });
    const { result } = renderStepper();
    act(() => {
      result.current(1);
      result.current(1);
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it('reports a goal that could not be saved', async () => {
    const server = fakeServer();
    const onFailed = vi.fn();
    const { result } = renderStepper(onFailed);
    await act(async () => {
      result.current(-1);
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      server.inFlight.shift()?.fail();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(client.getQueryData<TodayPrefs>(todayPrefsKey)?.dailyGoal).toBe(START.dailyGoal);
  });
});
