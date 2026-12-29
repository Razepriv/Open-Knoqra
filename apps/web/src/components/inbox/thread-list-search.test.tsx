// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetFoundMessage, useFoundMessage } from '../../lib/found-message';
import type { Conversation, MessageSearchHit } from '../../lib/inbox';

/** The Desk thread list's search: conversations first, then the messages whose words match. */
const state = vi.hoisted(() => ({
  conversations: [] as Conversation[],
  hits: [] as MessageSearchHit[],
  senders: [{ channel: 'sms' }] as { channel: string; holdsEverySend?: boolean }[],
  /** What a debounce longer than the conversation search's still holds; null when caught up. */
  lag: null as string | null,
  delays: [] as number[],
  searched: [] as string[],
}));

vi.mock('@knoqra/ui', async (importActual) => ({
  ...(await importActual<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../lib/use-debounced-value', () => ({
  useDebouncedValue: (value: string, delayMs: number) => {
    state.delays.push(delayMs);
    return delayMs > 250 && state.lag !== null ? state.lag : value;
  },
}));
vi.mock('./channels-bar', () => ({ ChannelsBar: () => null }));
vi.mock('./new-thread-dialog', () => ({ NewThreadDialog: () => null }));
vi.mock('../../lib/inbox', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/inbox')>();
  return {
    ...actual,
    useSenders: () => ({
      isPending: false,
      data: { items: state.senders, sandboxAvailable: false },
    }),
    useConversations: () => ({
      isPending: false,
      isError: false,
      data: { pages: [{ items: state.conversations, nextCursor: null }] },
      hasNextPage: false,
    }),
    useMessageSearch: (q: string) => {
      state.searched.push(q);
      const on = q.length >= actual.MIN_MESSAGE_SEARCH;
      return {
        data: on ? { pages: [{ items: state.hits, nextCursor: null }] } : undefined,
        isError: false,
        isFetching: false,
        hasNextPage: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
      };
    },
  };
});

import { MESSAGE_SEARCH_DEBOUNCE_MS, ThreadList } from './thread-list';

afterEach(() => {
  cleanup();
  state.conversations = [];
  state.hits = [];
  state.senders = [{ channel: 'sms' }];
  state.lag = null;
  state.delays = [];
  state.searched = [];
  forgetFoundMessage();
});

const conversation: Conversation = {
  id: 'cv_2',
  channel: 'sms',
  contact: { id: 'ct_2', displayName: 'Maya Lin', phone: '+12025550142', company: null },
  lastActivityAt: '2026-11-11T09:58:00Z',
  lastInboundAt: '2026-11-11T09:58:00Z',
  lastMessagePreview: 'Hi',
  lastMessageDirection: 'inbound',
  lastMessageStatus: 'received',
  unreadCount: 0,
  composer: { mode: 'free', reason: 'ok', windowExpiresAt: null },
};

const hit: MessageSearchHit = {
  messageId: 'msg_9',
  conversationId: 'cv_1',
  channel: 'whatsapp',
  direction: 'inbound',
  occurredAt: '2026-11-04T09:58:00Z',
  snippet: '… the invoice for March is attached',
  match: { start: 6, length: 7 },
  contact: { id: 'ct_1', displayName: 'Omar Haddad', phone: '+12025550187', company: null },
};

function list(onSelect = vi.fn()) {
  render(
    <ThreadList
      filter="all"
      onFilterChange={() => {}}
      onSelect={onSelect}
      onOpenTemplates={() => {}}
    />,
  );
  return onSelect;
}

const type = (words: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search conversations and messages' }), {
    target: { value: words },
  });

describe('searching from the Desk thread list', () => {
  it('lists matching messages under the conversations and opens one at the message', () => {
    state.conversations = [conversation];
    state.hits = [hit];
    const onSelect = list();
    type('invoice');
    expect(screen.getByRole('list', { name: 'Conversations' })).toBeTruthy();
    const messages = screen.getByRole('region', { name: 'Messages' });
    expect(messages).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Omar Haddad/ }));
    expect(onSelect).toHaveBeenCalledWith('cv_1');
    const found = renderHook(() => useFoundMessage('cv_1')).result.current;
    expect(found).toMatchObject({
      conversationId: 'cv_1',
      messageId: 'msg_9',
      snippet: '… the invoice for March is attached',
    });
  });

  it('shows the messages alone when no conversation matched, without "no match" words', () => {
    state.hits = [hit];
    list();
    type('invoice');
    expect(screen.getByRole('region', { name: 'Messages' })).toBeTruthy();
    expect(screen.queryByText(/No conversations/)).toBeNull();
  });

  it('says nothing matched, messages included', () => {
    list();
    type('zebra');
    expect(screen.getByText('No conversations or messages match "zebra".')).toBeTruthy();
  });

  it('does not search message text below three characters', () => {
    state.hits = [hit];
    list();
    type('in');
    expect(screen.queryByRole('region', { name: 'Messages' })).toBeNull();
    expect(screen.getByText('No conversations match "in".')).toBeTruthy();
  });

  it('waits for a longer pause before searching message text, and shows no earlier hits', () => {
    state.hits = [hit];
    state.lag = 'inv';
    list();
    type('invoice');
    expect(state.delays).toContain(MESSAGE_SEARCH_DEBOUNCE_MS);
    expect(MESSAGE_SEARCH_DEBOUNCE_MS).toBeGreaterThanOrEqual(500);
    expect(state.searched).not.toContain('invoice');
    // The hits for "inv" are not shown under "invoice"; it says it is searching.
    expect(screen.getByText('Searching messages…')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Messages' })).toBeNull();
    expect(screen.queryByText(/No conversations/)).toBeNull();
  });

  it('a paused SMS conversation reads receive only when every text is held', () => {
    state.senders = [{ channel: 'sms', holdsEverySend: true }];
    state.conversations = [
      {
        ...conversation,
        composer: { mode: 'paused', reason: 'registration_pending', windowExpiresAt: null },
      },
    ];
    list();
    expect(screen.getByText('Receive only')).toBeTruthy();
  });

  it('a plain click on a conversation opens it at the newest message, not at an old hit', () => {
    state.conversations = [conversation];
    state.hits = [{ ...hit, conversationId: 'cv_2' }];
    const onSelect = list();
    type('invoice');
    fireEvent.click(screen.getByRole('button', { name: /Omar Haddad/ }));
    expect(renderHook(() => useFoundMessage('cv_2')).result.current).not.toBeNull();
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /Maya Lin/ }));
    });
    expect(onSelect).toHaveBeenLastCalledWith('cv_2');
    expect(renderHook(() => useFoundMessage('cv_2')).result.current).toBeNull();
  });
});
