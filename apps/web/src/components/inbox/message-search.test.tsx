// @vitest-environment jsdom
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetFoundMessage, rememberFoundMessage } from '../../lib/found-message';
import type { MessageSearchHit, ThreadItem, useMessageSearch } from '../../lib/inbox';
import { threadKey } from '../../lib/inbox';

/**
 * Searching older message text from the Desk Inbox: the request, the hits under the conversations,
 * and the thread opening at the message it found.
 */
const GET = vi.hoisted(() => vi.fn());
vi.mock('../../lib/api', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/api')>()),
  api: { GET },
}));
vi.mock('@knoqra/ui', async (importActual) => ({
  ...(await importActual<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));

import { useMessageSearch as useSearch } from '../../lib/inbox';
import { MESSAGE_SEARCH_FAILED, MessageHits, snippetParts } from './message-hits';
import { FOUND_AUTO_PAGES, ThreadMessages } from './thread-messages';

const ok = (data: unknown) => ({ data: { data, error: null }, response: { status: 200 } });

type ThreadPages = { pages: { items: ThreadItem[]; nextCursor: string | null }[] };

afterEach(() => {
  cleanup();
  GET.mockReset();
  forgetFoundMessage();
});

function withClient(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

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

function Probe({ q }: { q: string }) {
  const search = useSearch(q);
  return <p>{search.isError ? 'failed' : `${search.data?.pages[0]?.items.length ?? 'none'}`}</p>;
}

describe('the message search request', () => {
  it('asks for the words, 20 at a time, from three characters', async () => {
    GET.mockResolvedValue(ok({ items: [hit], nextCursor: null }));
    withClient(<Probe q="invoice" />);
    expect(await screen.findByText('1')).toBeTruthy();
    expect(GET).toHaveBeenCalledWith('/api/v1/search/messages', {
      params: { query: { q: 'invoice', limit: 20 } },
      signal: expect.anything(),
    });
  });

  it('never asks below three characters', async () => {
    withClient(<Probe q="in" />);
    expect(screen.getByText('none')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(GET).not.toHaveBeenCalled();
  });

  it('does not ask again after a busy or slow answer, so the limit is not spent', async () => {
    GET.mockResolvedValue({
      data: undefined,
      error: { error: { code: 'search_timeout', message: 'slow' } },
      response: { status: 503 },
    });
    const client = new QueryClient(); // the app's default retries
    render(
      <QueryClientProvider client={client}>
        <Probe q="invoice" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('failed')).toBeTruthy();
    expect(GET).toHaveBeenCalledTimes(1);
  });

  it('does not search again when the window comes back into focus', async () => {
    GET.mockResolvedValue(ok({ items: [hit], nextCursor: null }));
    withClient(<Probe q="invoice" />);
    expect(await screen.findByText('1')).toBeTruthy();
    // Well past the 30 seconds the answer stays fresh.
    const later = Date.now() + 120_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(later);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(GET).toHaveBeenCalledTimes(1);
    now.mockRestore();
    focusManager.setFocused(undefined);
  });
});

type Search = ReturnType<typeof useMessageSearch>;
const searchOf = (over: Partial<Search>): Search =>
  ({
    data: undefined,
    isError: false,
    isFetching: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    refetch: vi.fn(),
    fetchNextPage: vi.fn(),
    ...over,
  }) as unknown as Search;

describe('the hits under the conversations', () => {
  const now = new Date('2026-11-11T10:00:00Z');

  it('shows who, where and when, marks the words, and opens the message', () => {
    const onOpen = vi.fn();
    render(
      <MessageHits
        search={searchOf({ data: { pages: [{ items: [hit], nextCursor: null }], pageParams: [] } })}
        now={now}
        onOpen={onOpen}
      />,
    );
    expect(screen.getByRole('region', { name: 'Messages' })).toBeTruthy();
    expect(screen.getByText('invoice').tagName).toBe('MARK');
    expect(screen.getByText(/WhatsApp ·/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Omar Haddad/ }));
    expect(onOpen).toHaveBeenCalledWith(hit);
  });

  it('pages on with More messages', () => {
    const fetchNextPage = vi.fn();
    render(
      <MessageHits
        search={searchOf({
          data: { pages: [{ items: [hit], nextCursor: 'c1' }], pageParams: [] },
          hasNextPage: true,
          fetchNextPage,
        })}
        now={now}
        onOpen={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More messages' }));
    expect(fetchNextPage).toHaveBeenCalled();
  });

  it('says a failed search plainly, with Try again, and never the server text', () => {
    const refetch = vi.fn();
    render(
      <MessageHits search={searchOf({ isError: true, refetch })} now={now} onOpen={() => {}} />,
    );
    expect(screen.getByRole('alert').textContent).toContain(MESSAGE_SEARCH_FAILED);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('says it is searching, and shows nothing once nothing matched', () => {
    const { rerender } = render(
      <MessageHits search={searchOf({ isFetching: true })} now={now} onOpen={() => {}} />,
    );
    expect(screen.getByText('Searching messages…')).toBeTruthy();
    rerender(
      <MessageHits
        search={searchOf({ data: { pages: [{ items: [], nextCursor: null }], pageParams: [] } })}
        now={now}
        onOpen={() => {}}
      />,
    );
    expect(screen.queryByRole('region', { name: 'Messages' })).toBeNull();
  });

  it('marks only a match the snippet holds', () => {
    expect(snippetParts({ snippet: 'abc', match: { start: 1, length: 5 } })).toEqual({
      before: 'abc',
      match: '',
      after: '',
    });
    expect(snippetParts({ snippet: 'abc', match: null }).before).toBe('abc');
  });
});

describe('the thread opened at a found message', () => {
  const item = (id: string, body: string, at: string): ThreadItem => ({
    kind: 'message',
    message: {
      id,
      conversationId: 'cv_1',
      channel: 'sms',
      direction: 'inbound',
      body,
      templateId: null,
      templateName: null,
      status: 'received',
      error: null,
      authorUserId: null,
      providerMessageId: null,
      clientMessageId: null,
      occurredAt: at,
      statusUpdatedAt: at,
      attachments: [],
      reactions: [],
      replyTo: null,
      replyable: false,
      templateParts: null,
    },
  });
  const page = (nextCursor: string | null) =>
    ok({
      items: [
        item('msg_2', 'See you then', '2026-11-11T09:00:00Z'),
        item('msg_1', 'The invoice is attached', '2026-11-10T09:00:00Z'),
      ],
      nextCursor,
    });

  it('rings the message and brings it into view', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    GET.mockResolvedValue(page(null));
    rememberFoundMessage({ conversationId: 'cv_1', messageId: 'msg_1', snippet: 'invoice' });
    withClient(<ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />);
    await screen.findByText('The invoice is attached');
    const found = document.querySelectorAll('[data-found="true"]');
    expect(found).toHaveLength(1);
    expect(found[0]?.textContent).toContain('The invoice is attached');
    expect(found[0]?.getAttribute('aria-label')).toBe('Found message');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(found[0]);
  });

  /** Pages by cursor: page n holds two messages of day n back, and a cursor on while n < last. */
  function paged(last: number, extra?: { page: number; item: ThreadItem }) {
    GET.mockImplementation(
      async (_path: string, init: { params: { query: { cursor?: string } } }) => {
        const n = Number(init.params.query.cursor ?? '0');
        const day = String(10 - Math.min(n, 9)).padStart(2, '0');
        const items = [
          item(`msg_p${n}_b`, `Page ${n} later`, `2026-10-${day}T10:00:00Z`),
          item(`msg_p${n}_a`, `Page ${n} earlier`, `2026-10-${day}T09:00:00Z`),
          ...(extra && extra.page === n ? [extra.item] : []),
        ];
        return ok({ items, nextCursor: n < last ? String(n + 1) : null });
      },
    );
  }

  it('loads earlier pages by itself to reach an older message, then rings it', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    paged(5, {
      page: 2,
      item: item('msg_old', 'The old quote for May', '2026-10-08T08:00:00Z'),
    });
    rememberFoundMessage({ conversationId: 'cv_1', messageId: 'msg_old', snippet: 'quote' });
    withClient(<ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />);
    expect(await screen.findByText('The old quote for May')).toBeTruthy();
    const found = document.querySelector('[data-found="true"]');
    expect(found?.textContent).toContain('The old quote for May');
    // It stopped once the message was there: pages 0, 1 and 2, not the rest.
    expect(GET).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('The message you found is further back.')).toBeNull();
    // The notice was kept in view while it loaded; the message is brought into view last.
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(found);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'center' });
  });

  it(`stops after ${FOUND_AUTO_PAGES} earlier pages, with the notice in view`, async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    paged(50);
    rememberFoundMessage({
      conversationId: 'cv_1',
      messageId: 'msg_old',
      snippet: '… the old quote for May',
    });
    withClient(<ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />);
    expect(await screen.findByText(`Page ${FOUND_AUTO_PAGES} earlier`)).toBeTruthy();
    expect(await screen.findByText('Use Load earlier to reach it.')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(GET).toHaveBeenCalledTimes(1 + FOUND_AUTO_PAGES);
    const notice = screen.getByTestId('found-message-further-back');
    expect(notice.textContent).toContain('The message you found is further back.');
    expect(notice.textContent).toContain('… the old quote for May');
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(notice);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'start' });
    expect(document.querySelector('[data-found="true"]')).toBeNull();
  });

  // The hit is never reached: past the pages it loads by itself, or gone (no earlier page at all).
  it.each([
    ['after the earlier pages it loads by itself', 50, `Page ${FOUND_AUTO_PAGES} earlier`],
    ['when there is no earlier page', 0, 'Page 0 earlier'],
  ])(
    'a message sent or received %s keeps the thread at the newest, not at the notice',
    async (_, last, lastShown) => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      paged(last);
      rememberFoundMessage({ conversationId: 'cv_1', messageId: 'msg_gone', snippet: 'quote' });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />
        </QueryClientProvider>,
      );
      expect(await screen.findByText(lastShown)).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(screen.getByTestId('found-message-further-back')).toBeTruthy();
      scrollIntoView.mockClear();
      // The reader's own reply lands at the bottom.
      act(() => {
        client.setQueryData(threadKey('cv_1'), (data: ThreadPages | undefined) =>
          data
            ? {
                ...data,
                pages: data.pages.map((p, i) =>
                  i === 0
                    ? {
                        ...p,
                        items: [item('msg_new', 'Just sent', '2026-11-11T09:59:00Z'), ...p.items],
                      }
                    : p,
                ),
              }
            : data,
        );
      });
      expect(await screen.findByText('Just sent')).toBeTruthy();
      expect(scrollIntoView).not.toHaveBeenCalled();
    },
  );

  it('opening the conversation again another way goes to the newest, not the old hit', async () => {
    GET.mockResolvedValue(page(null));
    rememberFoundMessage({ conversationId: 'cv_1', messageId: 'msg_1', snippet: 'invoice' });
    const first = withClient(
      <ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />,
    );
    await screen.findByText('The invoice is attached');
    expect(document.querySelector('[data-found="true"]')).not.toBeNull();
    first.unmount();
    // Later, from a contact's page or the address: a new view of the same conversation.
    withClient(<ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />);
    await screen.findByText('The invoice is attached');
    expect(document.querySelector('[data-found="true"]')).toBeNull();
  });

  it('choosing the same hit again brings the message into view again', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    GET.mockResolvedValue(page(null));
    const again = { conversationId: 'cv_1', messageId: 'msg_1', snippet: 'invoice' };
    rememberFoundMessage(again);
    withClient(<ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />);
    await screen.findByText('The invoice is attached');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    act(() => rememberFoundMessage(again));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));
    expect(document.querySelectorAll('[data-found="true"]')).toHaveLength(1);
  });

  it('another conversation, or none found, shows no ring', async () => {
    GET.mockResolvedValue(page(null));
    rememberFoundMessage({ conversationId: 'cv_other', messageId: 'msg_1', snippet: 'x' });
    withClient(<ThreadMessages conversationId="cv_1" now={new Date('2026-11-11T10:00:00Z')} />);
    await screen.findByText('The invoice is attached');
    expect(document.querySelector('[data-found="true"]')).toBeNull();
    expect(screen.queryByText('The message you found is further back.')).toBeNull();
    // Forgetting it takes the ring away at once.
    act(() => rememberFoundMessage({ conversationId: 'cv_1', messageId: 'msg_1', snippet: 'x' }));
    await waitFor(() => expect(document.querySelector('[data-found="true"]')).not.toBeNull());
    act(() => forgetFoundMessage());
    await waitFor(() => expect(document.querySelector('[data-found="true"]')).toBeNull());
  });
});
