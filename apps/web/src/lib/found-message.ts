import { useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * The message a search of message text last opened. The thread rings it and scrolls to it once it
 * is among the loaded messages; until then it says the message is further back. Kept in memory
 * only (never in the address), and only the last one.
 */
export interface FoundMessage {
  conversationId: string;
  messageId: string;
  /** The words around the match, for a message older than the loaded ones. */
  snippet: string;
}

/** A remembered hit. Each click makes a new one, so clicking the same hit again scrolls again. */
export interface OpenedFoundMessage extends FoundMessage {
  /** Tells one click from the next. */
  nonce: number;
}

interface Stored extends OpenedFoundMessage {
  /** A thread view has shown it: a view opened later (from a contact, the address) does not. */
  claimed: boolean;
}

let current: Stored | null = null;
let clicks = 0;
const listeners = new Set<() => void>();

export function rememberFoundMessage(found: FoundMessage): void {
  clicks += 1;
  current = { ...found, nonce: clicks, claimed: false };
  for (const listener of listeners) listener();
}

export function forgetFoundMessage(): void {
  if (current === null) return;
  current = null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The found message of this conversation, when a search opened this view at it: a hit not yet shown
 * by any view, or one this view took. The view takes it once shown, so opening the conversation
 * again another way goes to the newest message, not back to an old hit.
 */
export function useFoundMessage(conversationId: string): OpenedFoundMessage | null {
  const stored = useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
  const taken = useRef<number | null>(null);
  const forThis = stored && stored.conversationId === conversationId ? stored : null;
  const mine = forThis && (!forThis.claimed || taken.current === forThis.nonce) ? forThis : null;
  useEffect(() => {
    if (!mine || mine.claimed) return;
    mine.claimed = true;
    taken.current = mine.nonce;
  }, [mine]);
  return mine;
}
