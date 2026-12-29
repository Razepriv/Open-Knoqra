// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../lib/api';
import { type ConversationDetail, threadKey } from '../../lib/inbox';
import { FreeReply } from './composer-reply';

const post = vi.fn();
const onFailure = vi.fn();
let queryClient: QueryClient;

const conversation = (id: string) =>
  ({
    id,
    channel: 'sms',
    contact: { id: 'ct_1', displayName: 'Omar', phone: '+12025550187', company: null },
    composer: { mode: 'free', reason: null, windowExpiresAt: null },
  }) as unknown as ConversationDetail;

const refusal = (status: number, code: string, message: string) => ({
  error: { error: { code, message } },
  response: { status },
});

const show = (id: string) =>
  render(
    <QueryClientProvider client={queryClient}>
      <FreeReply conversation={conversation(id)} onFailure={onFailure} />
    </QueryClientProvider>,
  );
const box = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }));
const bubbles = (id: string) =>
  queryClient.getQueryData<{ pages: { items: unknown[] }[] }>(threadKey(id))?.pages[0]?.items;

beforeEach(() => {
  post.mockReset();
  onFailure.mockReset();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(api, 'POST').mockImplementation(post as unknown as typeof api.POST);
  vi.spyOn(api, 'GET').mockResolvedValue({
    data: { data: { items: [] } },
    response: { status: 200 },
  } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const loaded = (id: string) =>
  queryClient.setQueryData(threadKey(id), {
    pages: [{ items: [], nextCursor: null }],
    pageParams: [undefined],
  });

describe('a message the server refuses', () => {
  it.each([
    [402, 'spend_blocked', 'Not enough credit.'],
    [422, 'send_blocked', 'This contact opted out.'],
    [404, 'not_found', 'Not found.'],
  ])('comes back to the composer (%i %s)', async (status, code, message) => {
    const id = `cv_${status}`;
    loaded(id);
    post.mockResolvedValue(refusal(status, code, message));
    show(id);
    type('A long answer');
    send();
    expect(box().value).toBe('');
    await waitFor(() => expect(box().value).toBe('A long answer'));
    expect(onFailure.mock.lastCall?.[0]?.message).toBeTruthy();
    expect(bubbles(id)).toEqual([]);
  });

  it('goes before what was typed meanwhile, both messages when two are refused', async () => {
    loaded('cv_two');
    const answers: ((value: unknown) => void)[] = [];
    post.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    show('cv_two');
    type('First');
    send();
    await waitFor(() => expect(answers).toHaveLength(1));
    type('Second');
    send();
    await waitFor(() => expect(answers).toHaveLength(2));
    type('Third');
    answers[1]?.(refusal(402, 'spend_blocked', 'Not enough credit.'));
    await waitFor(() => expect(box().value).toBe('Second\nThird'));
    answers[0]?.(refusal(402, 'spend_blocked', 'Not enough credit.'));
    await waitFor(() => expect(box().value).toBe('First\nSecond\nThird'));
  });

  it('waits for the composer when another thread is open by then', async () => {
    loaded('cv_away');
    let answer: (value: unknown) => void = () => undefined;
    post.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const first = show('cv_away');
    type('Do not lose me');
    send();
    await waitFor(() => expect(post).toHaveBeenCalled());
    first.unmount();
    const other = show('cv_other');
    answer(refusal(402, 'spend_blocked', 'Not enough credit.'));
    await waitFor(() => expect(bubbles('cv_away')).toEqual([]));
    expect(box().value).toBe('');
    other.unmount();
    show('cv_away');
    await waitFor(() => expect(box().value).toBe('Do not lose me'));
  });

  it('comes back too when the thread was not loaded, so no bubble could keep it', async () => {
    post.mockResolvedValue(refusal(500, 'internal_error', 'boom'));
    show('cv_unloaded');
    type('Early bird');
    send();
    await waitFor(() => expect(post).toHaveBeenCalled());
    await waitFor(() => expect(box().value).toBe('Early bird'));
  });

  it('leaves the composer empty once a message is sent', async () => {
    loaded('cv_ok');
    post.mockImplementation(async (_path, { body }: { body: { clientMessageId: string } }) => ({
      data: {
        data: {
          id: 'msg_1',
          clientMessageId: body.clientMessageId,
          status: 'queued',
          occurredAt: '2026-12-22T10:00:00Z',
        },
      },
      response: { status: 200 },
    }));
    show('cv_ok');
    type('Hello');
    send();
    await waitFor(() => expect(bubbles('cv_ok')).toHaveLength(1));
    expect(box().value).toBe('');
  });
});
