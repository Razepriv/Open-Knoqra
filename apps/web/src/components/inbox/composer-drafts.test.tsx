// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../lib/api';
import { DeskQueryClient } from '../../lib/desk-query-client';
import { type ConversationDetail, threadKey } from '../../lib/inbox';
import { Composer } from './composer';

vi.mock('../../lib/setup', () => ({ usePhoneLine: () => ({ line: 'ready' }) }));

/** What is being written stays with its own conversation, reply and note apart, until it is sent. */

let queryClient: DeskQueryClient;
const post = vi.fn();
let run = 0;
let a: string;
let b: string;

const conversation = (id: string) =>
  ({
    id,
    channel: 'sms',
    contact: { id: 'ct_1', displayName: 'Omar', phone: '+12025550187', company: null },
    composer: { mode: 'free', reason: null, windowExpiresAt: null },
  }) as unknown as ConversationDetail;

const open = (id: string) => {
  cleanup();
  render(
    <QueryClientProvider client={queryClient}>
      <Composer conversation={conversation(id)} onManageTemplates={() => undefined} />
    </QueryClientProvider>,
  );
};
const box = (name: 'Message' | 'Note') =>
  screen.getByRole('textbox', { name }) as HTMLTextAreaElement;
const type = (name: 'Message' | 'Note', value: string) =>
  fireEvent.change(box(name), { target: { value } });
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

beforeEach(() => {
  run += 1;
  a = `cv_a${run}`;
  b = `cv_b${run}`;
  post.mockReset();
  queryClient = new DeskQueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const id of [a, b]) {
    queryClient.setQueryData(threadKey(id), {
      pages: [{ items: [], nextCursor: null }],
      pageParams: [undefined],
    });
  }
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

const refused = {
  error: { error: { code: 'spend_blocked', message: 'Not enough credit.' } },
  response: { status: 402 },
};

describe('a draft in the inbox', () => {
  it('is kept per conversation, and never shows in another', () => {
    open(a);
    type('Message', 'For A');
    open(b);
    expect(box('Message').value).toBe('');
    type('Message', 'For B');
    open(a);
    expect(box('Message').value).toBe('For A');
    open(b);
    expect(box('Message').value).toBe('For B');
  });

  it('is kept apart for the reply and the internal note', () => {
    open(a);
    type('Message', 'To the customer');
    tab('Internal note');
    expect(box('Note').value).toBe('');
    type('Note', 'For the team');
    tab('Reply');
    expect(box('Message').value).toBe('To the customer');
    open(b);
    open(a);
    tab('Internal note');
    expect(box('Note').value).toBe('For the team');
  });

  it('is gone once the message is sent', async () => {
    post.mockResolvedValue({
      data: { data: { id: 'msg_1', clientMessageId: 'c', status: 'queued', occurredAt: '' } },
      response: { status: 200 },
    });
    open(a);
    type('Message', 'Sent');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    open(b);
    open(a);
    expect(box('Message').value).toBe('');
  });

  it('comes after a refused message that was typed before it', async () => {
    let answer: (value: unknown) => void = () => undefined;
    post.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    open(a);
    type('Message', 'First');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    type('Message', 'Second');
    open(b);
    answer(refused);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(box('Message').value).toBe('');
    open(a);
    await waitFor(() => expect(box('Message').value).toBe('First\nSecond'));
  });

  it('of a note goes once it is saved, even if the thread was left meanwhile', async () => {
    let answer: (value: unknown) => void = () => undefined;
    post.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    open(a);
    tab('Internal note');
    type('Note', 'Saved');
    fireEvent.click(screen.getByRole('button', { name: 'Add note' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    open(b);
    answer({ data: { data: { id: 'nt_1' } }, response: { status: 200 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    open(a);
    tab('Internal note');
    expect(box('Note').value).toBe('');
  });

  it('is forgotten when the person signs out, a refused message too', async () => {
    post.mockResolvedValue(refused);
    open(a);
    type('Message', 'Refused');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    open(b);
    type('Message', 'Private');
    await new Promise((resolve) => setTimeout(resolve, 20));
    cleanup();
    // Every sign-out, and every sign-in, clears the query client.
    queryClient.clear();
    open(a);
    expect(box('Message').value).toBe('');
    open(b);
    expect(box('Message').value).toBe('');
  });
});
