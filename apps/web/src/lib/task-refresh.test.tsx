// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

const patch = vi.hoisted(() => vi.fn());

vi.mock('./api', async (importOriginal) => {
  const original = await importOriginal<typeof import('./api')>();
  return { ...original, api: { PATCH: patch } };
});

import { useUpdateTask } from './tasks';

afterEach(cleanup);

it('a task done while Today is still loading is counted once both have answered', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  let done = 0;
  const reads: Array<() => void> = [];
  patch.mockImplementation(async () => {
    done = 1;
    return { data: { data: { id: 'tk_1' } }, response: { status: 200 } };
  });

  // Each read counts when it is asked, and answers when the test says so.
  const { result } = renderHook(
    () => ({
      summary: useQuery({
        queryKey: ['today', 'summary', 'UTC'],
        queryFn: () => {
          const count = done;
          return new Promise<number>((resolve) => reads.push(() => resolve(count)));
        },
      }),
      update: useUpdateTask(),
    }),
    { wrapper },
  );
  expect(reads).toHaveLength(1);

  act(() => result.current.update.mutate({ id: 'tk_1', body: { status: 'done' } }));
  await waitFor(() => expect(done).toBe(1));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
    for (const answer of reads) answer();
  });
  await waitFor(() => expect(result.current.summary.data).toBe(1));
  expect(reads).toHaveLength(2);
});
