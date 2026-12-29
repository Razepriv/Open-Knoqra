import type { components } from '@knoqra/api-client';
import {
  canonicalTimeZone,
  DAILY_GOAL_MAX,
  DAILY_GOAL_MIN,
  type DayKey,
  normalizeWidgetOrder,
  TODAY_WIDGETS,
  type TodayWidget,
} from '@knoqra/core';
import {
  keepPreviousData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { api, throwIfFailed, useMe } from './api';
import { useEffectiveTimeZone } from './time-zone';

export type TodaySummary = components['schemas']['TodaySummary'];
export type TodayWeek = components['schemas']['TodayWeek'];
export type TodayWeekRow = TodayWeek['rows'][number];
export type ActivityEntry = components['schemas']['ActivityEntry'];
export type TodayPrefs = components['schemas']['TodayPrefs'];
export type TodayPrefsChanges = components['schemas']['UpdateTodayPrefs'];

// Everything sits under ['today'], so task changes (which invalidate ['today']) refresh Today.
export const todayKey = ['today'] as const;
const summaryKey = (timeZone: string) => [...todayKey, 'summary', timeZone] as const;
const weekKey = (timeZone: string, start: DayKey) =>
  [...todayKey, 'week', timeZone, start] as const;
export const todayPrefsKey = [...todayKey, 'prefs'] as const;
const PREFS_MUTATION_KEY = ['today-prefs-update'] as const;

/**
 * The zone that decides "today", and whether it is settled: until the account has loaded, the
 * saved zone is unknown, so asking would fetch the browser zone's day only to fetch again.
 */
function useTodayZone(): { timeZone: string; ready: boolean } {
  const me = useMe();
  // An old alias the browser reports (Asia/Calcutta) is sent under its current name.
  const timeZone = canonicalTimeZone(useEffectiveTimeZone());
  return { timeZone, ready: !me.isPending };
}

/** Streak, heatmap, goal and due counts for today in the user's zone. */
export function useTodaySummary() {
  const { timeZone, ready } = useTodayZone();
  return useQuery({
    queryKey: summaryKey(timeZone),
    enabled: ready,
    // Outcomes are logged all over the desk (notes, calls, tasks), so Today asks again on every visit.
    staleTime: 0,
    queryFn: async ({ signal }) =>
      throwIfFailed(
        await api.GET('/api/v1/today', { params: { query: { tz: timeZone } }, signal }),
        'Could not load today.',
      ),
  });
}

/** The week grid starting on Monday `start`. */
export function useWeek(start: DayKey) {
  const { timeZone, ready } = useTodayZone();
  return useQuery({
    queryKey: weekKey(timeZone, start),
    enabled: ready,
    staleTime: 0,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) =>
      throwIfFailed(
        await api.GET('/api/v1/today/week', {
          params: { query: { tz: timeZone, start } },
          signal,
        }),
        'Could not load this week.',
      ),
  });
}

export function useTodayPrefs() {
  return useQuery({
    queryKey: todayPrefsKey,
    queryFn: async ({ signal }) => {
      const prefs = throwIfFailed(
        await api.GET('/api/v1/me/today-prefs', { signal }),
        'Could not load your layout.',
      );
      return { ...prefs, widgetOrder: normalizeWidgetOrder(prefs.widgetOrder) };
    },
  });
}

/**
 * Per query client, the layout the server is known to hold: the answer to the last save, or, when a
 * run of saves starts, what was on screen before it. A failed save at the end of a run goes back to
 * this, never to a snapshot that still holds an earlier save's failed change.
 */
const confirmedLayout = new WeakMap<QueryClient, TodayPrefs>();

/**
 * Saves layout and goal changes. The screen changes at once and goes back if the save fails.
 *
 * Saves go one at a time, in the order they were made (a shared mutation scope): two requests in
 * flight together could land on the server in either order, and the older one landing last would
 * put the old layout back. Only the last save's answer is written to the screen, and a failed save
 * leaves the screen alone while a later one is still waiting. When the last save of a run fails,
 * the screen goes back to the layout the server last confirmed.
 *
 * `onFailed` hears of every save that fails, also one that fails while a later save waits: a
 * callback passed to `mutate` itself would only hear of the latest.
 */
export function useUpdateTodayPrefs({ onFailed }: { onFailed?: () => void } = {}) {
  const queryClient = useQueryClient();
  // Counts the save asking, so more than one means another save is pending: an earlier one in
  // onMutate, a later one (waiting its turn) in onSuccess and onError.
  const anotherSavePending = () => queryClient.isMutating({ mutationKey: PREFS_MUTATION_KEY }) > 1;
  return useMutation({
    mutationKey: PREFS_MUTATION_KEY,
    scope: { id: PREFS_MUTATION_KEY.join('.') },
    mutationFn: async (changes: TodayPrefsChanges) =>
      throwIfFailed(
        await api.PATCH('/api/v1/me/today-prefs', { body: changes }),
        'Could not save your layout.',
      ),
    onMutate: async (changes) => {
      // All before the first await, so inside the press itself: a second press right after reads
      // this change from the cache (`useLatestTodayLayout`), however late the screen re-renders. A
      // read in flight is cancelled first, so its older answer never lands over the change.
      const cancelled = queryClient.cancelQueries({ queryKey: todayPrefsKey });
      const previous = queryClient.getQueryData<TodayPrefs>(todayPrefsKey);
      // The first save of a run: what is on screen now is what the server holds.
      if (!anotherSavePending()) {
        if (previous) confirmedLayout.set(queryClient, previous);
        else confirmedLayout.delete(queryClient);
      }
      if (previous)
        queryClient.setQueryData<TodayPrefs>(todayPrefsKey, { ...previous, ...changes });
      await cancelled;
      return { previous };
    },
    onError: (_error, _changes, context) => {
      onFailed?.();
      // A later save still waiting holds the newer layout: rolling back would undo it on screen.
      // Its own answer, or its own failure, settles the screen.
      if (anotherSavePending()) return;
      const back = confirmedLayout.get(queryClient) ?? context?.previous;
      if (back) queryClient.setQueryData(todayPrefsKey, back);
      void queryClient.invalidateQueries({ queryKey: todayPrefsKey });
    },
    onSuccess: (saved) => {
      confirmedLayout.set(queryClient, saved);
      // A later change still waiting would be undone for a moment by this older answer.
      if (!anotherSavePending()) queryClient.setQueryData(todayPrefsKey, saved);
    },
    onSettled: (_saved, _error, changes) => {
      if (changes.dailyGoal !== undefined) {
        void queryClient.invalidateQueries({ queryKey: [...todayKey, 'summary'] });
      }
    },
  });
}

/** The widgets in their saved order, split into those on screen and those hidden. */
export interface TodayLayout {
  order: TodayWidget[];
  hidden: TodayWidget[];
  visible: TodayWidget[];
  stillHidden: TodayWidget[];
  /** The widgets on screen, then the hidden ones: the order a move or swap is saved in. */
  fullOrder: TodayWidget[];
}

/** The layout `prefs` describe; the default order when there are none yet. */
export function todayLayout(prefs: TodayPrefs | undefined): TodayLayout {
  const order = prefs?.widgetOrder ?? [...TODAY_WIDGETS];
  const hidden = prefs?.hiddenWidgets ?? [];
  const visible = visibleWidgets(order, hidden);
  const stillHidden = order.filter((widget) => hidden.includes(widget));
  return { order, hidden, visible, stillHidden, fullOrder: [...visible, ...stillHidden] };
}

/**
 * The layout with every change made so far, read from the cache at the moment of a press. The last
 * render can lag a quick second press, and a change built on it would drop the first one.
 */
export function useLatestTodayLayout(): () => TodayLayout {
  const queryClient = useQueryClient();
  return () => todayLayout(queryClient.getQueryData<TodayPrefs>(todayPrefsKey));
}

/**
 * Steps the daily goal by one, within its limits, from the goal with every earlier step in it (the
 * cache), not the last render: two quick presses raise it by two. At a limit it saves nothing, and
 * so it does before the saved layout has loaded: with nothing in the cache a step would not be in
 * it either, and a quick second press would send the same goal again.
 */
export function useStepDailyGoal({ onFailed }: { onFailed: () => void }): (delta: -1 | 1) => void {
  const queryClient = useQueryClient();
  const update = useUpdateTodayPrefs({ onFailed });
  return (delta) => {
    const current = queryClient.getQueryData<TodayPrefs>(todayPrefsKey)?.dailyGoal;
    if (current === undefined) return;
    const next = Math.min(DAILY_GOAL_MAX, Math.max(DAILY_GOAL_MIN, current + delta));
    if (next !== current) update.mutate({ dailyGoal: next });
  };
}

/** `order` with `widget` moved one place earlier (-1) or later (1). A new array; edges stay put. */
export function moveWidget(
  order: readonly TodayWidget[],
  widget: TodayWidget,
  delta: -1 | 1,
): TodayWidget[] {
  const from = order.indexOf(widget);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= order.length) return [...order];
  return order.map((item, index) => {
    if (index === from) return order[to] ?? item;
    if (index === to) return widget;
    return item;
  });
}

/** `order` with `a` and `b` trading places. A new array; unchanged if either is missing. */
export function swapWidgets(
  order: readonly TodayWidget[],
  a: TodayWidget,
  b: TodayWidget,
): TodayWidget[] {
  if (!order.includes(a) || !order.includes(b)) return [...order];
  return order.map((item) => {
    if (item === a) return b;
    if (item === b) return a;
    return item;
  });
}

/** The widgets on screen, in the saved order. */
export function visibleWidgets(
  order: readonly TodayWidget[],
  hidden: readonly TodayWidget[],
): TodayWidget[] {
  return order.filter((widget) => !hidden.includes(widget));
}

/** Shows `widget` again, placed after the widgets already on screen. */
export function restoreWidget(
  order: readonly TodayWidget[],
  hidden: readonly TodayWidget[],
  widget: TodayWidget,
): { widgetOrder: TodayWidget[]; hiddenWidgets: TodayWidget[] } {
  const hiddenWidgets = hidden.filter((item) => item !== widget);
  const visible = visibleWidgets(order, hidden);
  const stillHidden = order.filter((item) => hiddenWidgets.includes(item));
  return { widgetOrder: [...visible, widget, ...stillHidden], hiddenWidgets };
}
