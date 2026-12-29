// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Voicemail } from '../../lib/calls';

const mutate = vi.hoisted(() => vi.fn());
const line = vi.hoisted(() => ({ current: 'knoqra' as string }));

vi.mock('../../lib/calls', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/calls')>()),
  useMarkListened: () => ({ mutate, isPending: false, isError: false, error: null }),
}));
vi.mock('../../lib/setup', () => ({ usePhoneLine: () => ({ line: line.current }) }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
// jsdom has no layout, which the ASCII reveal measures: the tests read the markup instead.
vi.mock('@knoqra/ui', async (importActual) => ({
  ...(await importActual<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { VoicemailList } from './voicemail-list';

const message: Voicemail = {
  id: 'vm_0123456789abcdef0123456789abcdef',
  callId: 'call_1',
  contact: null,
  fromE164: '+12025550111',
  durationSeconds: 15,
  transcript: null,
  audioUrl: '/api/voicemail-audio/vm_0123456789abcdef0123456789abcdef?o=org&e=1&s=sig',
  listenedAt: null,
  createdAt: '2026-12-14T10:00:00.000Z',
};

function show(items: Voicemail[]) {
  const query = { data: items, isPending: false, isError: false, refetch: vi.fn() };
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <VoicemailList query={query as never} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  mutate.mockReset();
  line.current = 'knoqra';
});

describe('VoicemailList', () => {
  it('plays a kept message and marks it listened when it starts', () => {
    const { container } = show([message]);
    const audio = container.querySelector('audio');
    expect(audio?.getAttribute('src')).toBe(message.audioUrl);
    expect(audio?.hasAttribute('controls')).toBe(true);
    expect(audio?.getAttribute('preload')).toBe('none');
    fireEvent.play(audio as HTMLAudioElement);
    expect(mutate).toHaveBeenCalledWith(message.id);
    expect(screen.queryByText(/Audio playback arrives/)).toBeNull();
  });

  it('never marks a message listened again on play', () => {
    const { container } = show([{ ...message, listenedAt: '2026-12-14T10:01:00.000Z' }]);
    fireEvent.play(container.querySelector('audio') as HTMLAudioElement);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('shows no player for a message without audio', () => {
    line.current = 'own_provider';
    const { container } = show([{ ...message, audioUrl: null }]);
    expect(container.querySelector('audio')).toBeNull();
    expect(screen.getByText(/Audio playback arrives/)).toBeTruthy();
  });
});
