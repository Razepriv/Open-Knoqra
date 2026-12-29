import { useEffect, useSyncExternalStore } from 'react';
import { type Call, isMissedCall, useCalls } from './calls';

const STORAGE_KEY = 'knoqra.callsSeenAt';
const listeners = new Set<() => void>();

/** When Calls was last viewed, in ms. The first ever visit counts as now, so old calls never badge. */
export function callsSeenAt(): number {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    if (Number.isFinite(saved) && saved > 0) return saved;
    const now = Date.now();
    localStorage.setItem(STORAGE_KEY, String(now));
    return now;
  } catch {
    return 0;
  }
}

/** Marks every call so far as seen: the badge clears. */
export function markCallsSeen(now = Date.now()): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(now));
  } catch {
    // Storage is blocked: the badge clears when the page reloads.
  }
  for (const listener of listeners) listener();
}

/** Missed calls that came in after `seenAt`. */
export function missedSince(calls: readonly Call[], seenAt: number): number {
  return calls.filter((call) => isMissedCall(call) && Date.parse(call.createdAt) > seenAt).length;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The number on the Calls nav item: inbound calls nobody answered since Calls was last viewed.
 * Viewing Calls (`viewing`) clears it, and keeps it clear while the page is open.
 */
export function useMissedCount(viewing: boolean): number {
  const calls = useCalls('inbound');
  const seenAt = useSyncExternalStore(subscribe, callsSeenAt, () => 0);
  useEffect(() => {
    if (!viewing) return;
    // Seen on arrival, and again on leaving, so a call that came in meanwhile never badges.
    markCallsSeen();
    return () => markCallsSeen();
  }, [viewing]);
  if (viewing) return 0;
  return missedSince(calls.data?.pages.flatMap((page) => page.items) ?? [], seenAt);
}
