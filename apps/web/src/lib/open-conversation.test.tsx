// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { conversationsRoot, useConversations, useOpenConversation } from './inbox';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('opening a conversation with a contact', () => {
  it('answers at once, while the conversation list is still being read again', async () => {
    let lists = 0;
    vi.spyOn(api, 'GET').mockImplementation((async () => {
      lists += 1;
      if (lists > 1) await new Promise(() => undefined);
      return {
        data: { data: { items: [], nextCursor: null } },
        response: { status: 200 },
      };
    }) as unknown as typeof api.GET);
    vi.spyOn(api, 'POST').mockResolvedValue({
      data: { data: { id: 'cv_1' } },
      response: { status: 200 },
    } as never);
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({ list: useConversations('all', ''), open: useOpenConversation() }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    const onSuccess = vi.fn();
    act(() => result.current.open.mutate({ contactId: 'ct_1', channel: 'sms' }, { onSuccess }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    // The list is still on its way.
    expect(lists).toBe(2);
    expect(queryClient.isFetching({ queryKey: conversationsRoot })).toBe(1);
  });
});
