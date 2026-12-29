import { useSyncExternalStore } from 'react';
import type { SendVariables } from './inbox';

/**
 * Messages that were not sent and are not shown in the thread, by conversation, waiting for that
 * conversation's composer to take them back. Kept outside React: the composer may be gone when
 * the refusal arrives (another thread is open, or the refusal itself blocked the composer), and
 * what the person wrote must still be there when it returns.
 */
export interface RefusedSend {
  input: SendVariables;
  error: unknown;
}

const waiting = new Map<string, RefusedSend[]>();
const listeners = new Set<() => void>();
const NONE: readonly RefusedSend[] = [];

function changed(): void {
  for (const listener of listeners) listener();
}

export function keepRefusedSend(conversationId: string, refused: RefusedSend): void {
  waiting.set(conversationId, [...(waiting.get(conversationId) ?? []), refused]);
  changed();
}

/** Hands over what waits for this conversation, oldest first, and forgets it. */
export function takeRefusedSends(conversationId: string): readonly RefusedSend[] {
  const taken = waiting.get(conversationId) ?? NONE;
  if (taken.length > 0) {
    waiting.delete(conversationId);
    changed();
  }
  return taken;
}

/** Forgets them all: the person signed out. */
export function forgetRefusedSends(): void {
  waiting.clear();
  changed();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** What waits for this conversation's composer now. */
export function useRefusedSends(conversationId: string): readonly RefusedSend[] {
  return useSyncExternalStore(subscribe, () => waiting.get(conversationId) ?? NONE);
}
