// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../lib/api';
import type { ConversationDetail } from '../../lib/inbox';
import { FreeReply } from './composer-reply';

/** Leaving the thread while a voice note records (or is about to) must turn the microphone off. */

const conversation = {
  id: 'cv_voice',
  channel: 'whatsapp',
  contact: { id: 'ct_1', displayName: 'Omar', phone: '+12025550187', company: null },
  composer: { mode: 'free', reason: null, windowExpiresAt: null },
} as unknown as ConversationDetail;

let tracks: { stop: ReturnType<typeof vi.fn> }[];
let getUserMedia: ReturnType<typeof vi.fn>;
let recorderFails: boolean;

const stream = () => {
  const track = { stop: vi.fn() };
  tracks.push(track);
  return { getTracks: () => [track] };
};

class FakeRecorder {
  static isTypeSupported = (type: string) => type.startsWith('audio/ogg');
  state = 'inactive';
  onstop: (() => void) | null = null;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  constructor() {
    if (recorderFails) throw new Error('No encoder.');
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['x']) });
    queueMicrotask(() => this.onstop?.());
  }
}

class FakeAudio {
  createAnalyser = () => ({ fftSize: 0, getByteTimeDomainData: () => undefined });
  createMediaStreamSource = () => ({ connect: () => undefined });
  close = async () => undefined;
}

beforeEach(() => {
  tracks = [];
  recorderFails = false;
  getUserMedia = vi.fn(async () => stream());
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('AudioContext', FakeAudio);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.spyOn(api, 'GET').mockResolvedValue({
    data: { data: { items: [] } },
    response: { status: 200 },
  } as never);
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (onFailure = vi.fn()) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FreeReply conversation={conversation} onFailure={onFailure} />
    </QueryClientProvider>,
  );
const press = () => fireEvent.click(screen.getByRole('button', { name: 'Record a voice message' }));

describe('the microphone of a voice note', () => {
  it('goes off when the thread is left while it records', async () => {
    const view = show();
    press();
    await screen.findByRole('status', { name: 'Recording a voice message' });
    expect(tracks[0]?.stop).not.toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(tracks[0]?.stop).toHaveBeenCalled());
  });

  it('goes off when the thread was left before the browser gave the microphone', async () => {
    let allow: () => void = () => undefined;
    getUserMedia.mockImplementation(
      () =>
        new Promise((resolve) => {
          allow = () => resolve(stream());
        }),
    );
    const view = show();
    press();
    view.unmount();
    await act(async () => allow());
    await waitFor(() => expect(tracks[0]?.stop).toHaveBeenCalled());
  });

  it('is opened once when Record is pressed twice', async () => {
    show();
    press();
    press();
    await screen.findByRole('status', { name: 'Recording a voice message' });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('goes off when the recorder cannot start', async () => {
    recorderFails = true;
    const onFailure = vi.fn();
    show(onFailure);
    press();
    await waitFor(() => expect(onFailure.mock.lastCall?.[0]?.message).toBe('No encoder.'));
    expect(tracks[0]?.stop).toHaveBeenCalled();
  });

  it('still sends the note when the thread is left right after Send', async () => {
    const upload = vi.fn(async () => new Response(JSON.stringify({ data: { id: 'at_1' } })));
    vi.stubGlobal('fetch', upload);
    const post = vi.spyOn(api, 'POST').mockResolvedValue({
      data: { data: { id: 'msg_1', clientMessageId: 'c', status: 'queued', occurredAt: '' } },
      response: { status: 200 },
    } as never);
    const view = show();
    press();
    await screen.findByRole('status', { name: 'Recording a voice message' });
    fireEvent.click(screen.getByRole('button', { name: 'Send voice message' }));
    view.unmount();
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(tracks[0]?.stop).toHaveBeenCalled();
  });
});
