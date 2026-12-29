import { describe, expect, it, vi } from 'vitest';
import { type TelnyxClientCtor, TelnyxVoiceClient } from './telnyx-voice-client';

type Handler = (payload?: unknown) => void;

class StubCall {
  hangup = vi.fn();
  answer = vi.fn();
  muteAudio = vi.fn();
  unmuteAudio = vi.fn();
  dtmf = vi.fn();
  stopRingback = vi.fn();
  playRingtone = vi.fn();
  stopRingtone = vi.fn();
  options?: { remoteCallerNumber?: string; remoteCallerName?: string };
}

class StubClient {
  static last: StubClient | undefined;
  handlers = new Map<string, Handler>();
  call = new StubCall();
  constructor(readonly options: Record<string, unknown>) {
    StubClient.last = this;
  }
  on(event: string, handler: Handler) {
    this.handlers.set(event, handler);
    return this;
  }
  off(event: string) {
    this.handlers.delete(event);
    return this;
  }
  connect() {
    queueMicrotask(() => this.handlers.get('telnyx.ready')?.());
  }
  disconnect() {}
  newCall = vi.fn(() => this.call);
  emit(event: string, payload?: unknown) {
    this.handlers.get(event)?.(payload);
  }
}

async function connected(extra: ConstructorParameters<typeof TelnyxVoiceClient>[0] = {}) {
  const client = new TelnyxVoiceClient({
    loadSdk: async () => ({ TelnyxRTC: StubClient as unknown as TelnyxClientCtor }),
    createRemoteAudio: () => null,
    ...extra,
  });
  await client.connect({ provider: 'telnyx', token: 'jwt' });
  return { client, stub: StubClient.last as StubClient };
}

function ring(stub: StubClient, number = '+12025550142', name?: string) {
  const call = new StubCall();
  call.options = { remoteCallerNumber: number, ...(name ? { remoteCallerName: name } : {}) };
  stub.emit('telnyx.notification', {
    type: 'callUpdate',
    call: Object.assign(call, { state: 'ringing', direction: 'inbound' }),
  });
  return call;
}

describe('ring sounds on the Telnyx line', () => {
  it('gives the SDK the ringtone and ringback files, and leaves the push-while-active flag off', async () => {
    const { stub } = await connected();
    expect(stub.options).toMatchObject({
      ringtoneFile: '/ringtone.wav',
      ringbackFile: '/ringback.wav',
      pushWhenActive: false,
    });
  });

  it('takes other sound files when given them', async () => {
    const { stub } = await connected({ ringtoneFile: '/a.wav', ringbackFile: '/b.wav' });
    expect(stub.options).toMatchObject({ ringtoneFile: '/a.wav', ringbackFile: '/b.wav' });
  });

  it('stops the ringback when early media starts, and not before', async () => {
    const { client, stub } = await connected();
    await client.dial({ callId: 'cl_1', to: '+1', from: '+2', clientState: 'x' });
    stub.emit('telnyx.notification', {
      type: 'callUpdate',
      call: Object.assign(stub.call, { state: 'ringing', direction: 'outbound' }),
    });
    expect(stub.call.stopRingback).not.toHaveBeenCalled();
    stub.emit('telnyx.notification', {
      type: 'callUpdate',
      call: Object.assign(stub.call, { state: 'early', direction: 'outbound' }),
    });
    expect(stub.call.stopRingback).toHaveBeenCalledTimes(1);
  });
});

describe('the invite from the SDK', () => {
  it('tells the desk who is calling as soon as it rings, once', async () => {
    const onIncoming = vi.fn();
    const { stub } = await connected({ onIncoming });
    const call = ring(stub, '+12025550142', 'Ada');
    expect(onIncoming).toHaveBeenCalledWith({ from: '+12025550142', name: 'Ada' });
    // The same call reporting ringing again does not ring twice.
    stub.emit('telnyx.notification', { type: 'callUpdate', call });
    expect(onIncoming).toHaveBeenCalledTimes(1);
  });

  it('answers the SDK call before any server id is known, and takes the id later', async () => {
    const { client, stub } = await connected();
    const call = ring(stub);
    expect(client.hasIncoming()).toBe(true);
    await client.answerIncoming(null);
    expect(call.answer).toHaveBeenCalledTimes(1);
    client.attachCall('cl_server');
    await client.hangup('cl_server');
    expect(call.hangup).toHaveBeenCalledTimes(1);
  });

  it('tells the desk when the caller gives up before it was answered', async () => {
    const onIncomingEnded = vi.fn();
    const { stub } = await connected({ onIncomingEnded });
    const call = ring(stub);
    stub.emit('telnyx.notification', {
      type: 'callUpdate',
      call: Object.assign(call, { state: 'hangup' }),
    });
    expect(onIncomingEnded).toHaveBeenCalledTimes(1);
  });

  it('rejects a ringing call on decline', async () => {
    const { client, stub } = await connected();
    const call = ring(stub);
    client.declineIncoming();
    expect(call.hangup).toHaveBeenCalledTimes(1);
    expect(client.hasIncoming()).toBe(false);
  });
});

describe('a second call while one is live', () => {
  async function onACall(extra: Parameters<typeof connected>[0] = {}) {
    const line = await connected(extra);
    await line.client.dial({ callId: 'cl_1', to: '+1', from: '+2', clientState: 'x' });
    return line;
  }

  it('is reported, without ringing over the conversation', async () => {
    const onIncoming = vi.fn();
    const { stub } = await onACall({ onIncoming });
    const second = ring(stub, '+12025550177');
    expect(onIncoming).toHaveBeenCalledWith({ from: '+12025550177', name: null });
    expect(second.stopRingtone).toHaveBeenCalled();
  });

  it('is declined without touching the live call', async () => {
    const onCallEnded = vi.fn();
    const { client, stub } = await onACall({ onCallEnded });
    const second = ring(stub);
    client.declineIncoming();
    stub.emit('telnyx.notification', {
      type: 'callUpdate',
      call: Object.assign(second, { state: 'hangup' }),
    });
    expect(second.hangup).toHaveBeenCalledTimes(1);
    expect(stub.call.hangup).not.toHaveBeenCalled();
    expect(stub.call.muteAudio).not.toHaveBeenCalled();
    expect(onCallEnded).not.toHaveBeenCalled();
    client.sendDigits('5');
    expect(stub.call.dtmf).toHaveBeenCalledWith('5');
  });

  it.each(['here', 'by the far end'])('rings aloud once the live call ends %s', async (how) => {
    const { client, stub } = await onACall();
    const second = ring(stub);
    expect(second.playRingtone).not.toHaveBeenCalled();
    if (how === 'here') await client.hangup('cl_1');
    else {
      stub.emit('telnyx.notification', {
        type: 'callUpdate',
        call: Object.assign(stub.call, { state: 'hangup' }),
      });
    }
    expect(second.playRingtone).toHaveBeenCalledTimes(1);
  });

  it('leaves the ring of a first call alone', async () => {
    const { stub } = await connected();
    expect(ring(stub).stopRingtone).not.toHaveBeenCalled();
  });
});
