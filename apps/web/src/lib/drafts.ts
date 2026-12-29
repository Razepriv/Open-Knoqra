import { useSyncExternalStore } from 'react';
import type { Attachment, Message } from './inbox';

/**
 * What is being written in the inbox and not sent yet: one draft per conversation for the reply and
 * one for the internal note. Kept in this page's memory only, never in the browser's storage: a
 * shared computer keeps no trace of it. It goes with a reload (which switching the workspace is)
 * and with every sign-out and sign-in (lib/desk-query-client.ts).
 */
export type DraftMode = 'reply' | 'note';

export interface Draft {
  body: string;
  /** An uploaded file waiting to go with the reply. */
  attachment?: Attachment | undefined;
  /** The message the reply quotes. */
  replyTo?: Message | undefined;
}

const EMPTY: Draft = { body: '' };
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const keyOf = (conversationId: string, mode: DraftMode) => `${mode}:${conversationId}`;

function changed(): void {
  for (const listener of listeners) listener();
}

export function readDraft(conversationId: string, mode: DraftMode): Draft {
  return drafts.get(keyOf(conversationId, mode)) ?? EMPTY;
}

/** Changes parts of a draft; one with nothing left in it is dropped. */
export function patchDraft(conversationId: string, mode: DraftMode, patch: Partial<Draft>): void {
  const next = { ...readDraft(conversationId, mode), ...patch };
  const key = keyOf(conversationId, mode);
  if (next.body === '' && !next.attachment && !next.replyTo) drafts.delete(key);
  else drafts.set(key, next);
  changed();
}

export function clearDraft(conversationId: string, mode: DraftMode): void {
  if (drafts.delete(keyOf(conversationId, mode))) changed();
}

export function forgetDrafts(): void {
  drafts.clear();
  changed();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDraft(conversationId: string, mode: DraftMode): Draft {
  return useSyncExternalStore(subscribe, () => readDraft(conversationId, mode));
}
