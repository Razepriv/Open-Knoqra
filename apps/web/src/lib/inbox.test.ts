import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { refetchThreadAfterWrite, sendErrorCopy, threadKey } from './inbox';

describe('sendErrorCopy', () => {
  it('asks the sender to wait when sending is rate limited', () => {
    const error = new ApiError(
      429,
      'Too many requests. Wait a minute and try again.',
      'rate_limited',
    );
    expect(sendErrorCopy(error)).toBe('Too many messages at once. Wait a minute and try again.');
  });

  it("shows the server's reason for a refused send", () => {
    const error = new ApiError(422, 'This conversation is paused.', 'send_paused');
    expect(sendErrorCopy(error)).toBe('This conversation is paused.');
  });

  it('falls back for any other failure', () => {
    expect(sendErrorCopy(new ApiError(500, 'boom', 'internal_error'))).toBe(
      'We could not send this message. Try again.',
    );
    expect(sendErrorCopy(new Error('offline'))).toBe('We could not send this message. Try again.');
  });
});

describe('refetchThreadAfterWrite', () => {
  /** A thread on screen (an observer) whose fetches each wait for `answer`. */
  function thread() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const answers: ((items: string[]) => void)[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey: threadKey('cv_1'),
      queryFn: () => new Promise<string[]>((resolve) => answers.push(resolve)),
    });
    const stop = observer.subscribe(() => undefined);
    const data = () => queryClient.getQueryData(threadKey('cv_1'));
    return { queryClient, answers, stop, data };
  }

  it('fetches again once a first load that read the thread before the write has landed', async () => {
    const { queryClient, answers, stop, data } = thread();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const done = refetchThreadAfterWrite(queryClient, 'cv_1');
    answers[0]?.(['earlier message']);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.(['earlier message', 'the note']);
    await done;
    expect(data()).toEqual(['earlier message', 'the note']);
    stop();
  });

  it('fetches once when the thread had already loaded', async () => {
    const { queryClient, answers, stop, data } = thread();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]?.(['earlier message']);
    await vi.waitFor(() => expect(data()).toEqual(['earlier message']));
    const done = refetchThreadAfterWrite(queryClient, 'cv_1');
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.(['earlier message', 'the note']);
    await done;
    expect(answers).toHaveLength(2);
    expect(data()).toEqual(['earlier message', 'the note']);
    stop();
  });
});
