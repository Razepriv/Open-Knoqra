import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_STATE_HEADER, type PlivoSdkCtor, PlivoVoiceClient } from './plivo-voice-client';
import { VoiceError } from './voice-client';

type Handler = (...args: unknown[]) => void;

/** The page's `onbeforeunload` handler, which Plivo's SDK sets itself. */
type UnloadWindow = { onbeforeunload?: ((event: Event) => void) | null };

class StubClient {
  handlers = new Map<string, Handler>();
  /** What `loginWithAccessToken` fires on the next microtask. */
  loginResult: 'onLogin' | 'onLoginFailed' | 'never' = 'onLogin';
  accepted = true;
  token: string | null = null;
  /** The SDK's `closeProtection` option. */
  closeProtection = false;
  /** The SDK ending the call by itself (its session's terminate), not through `hangup`. */
  terminate = vi.fn();
  call = vi.fn((_to: string, _headers: Record<string, string>) => {
    this.guardUnload();
    return this.accepted;
  });
  answer = vi.fn((_uuid?: string, _action?: string) => true);
  hangup = vi.fn(() => true);
  reject = vi.fn(() => true);
  mute = vi.fn(() => true);
  unmute = vi.fn(() => true);
  sendDtmf = vi.fn((_digit: string) => undefined);
  logout = vi.fn(() => true);
  removeAllListeners = vi.fn((event?: string) => {
    if (event) this.handlers.delete(event);
  });
  on(event: string, handler: Handler) {
    this.handlers.set(event, handler);
    return this;
  }
  loginWithAccessToken(token: string) {
    this.token = token;
    if (this.loginResult !== 'never') {
      const event = this.loginResult;
      queueMicrotask(() => this.handlers.get(event)?.());
    }
    return true;
  }
  emit(event: string, ...args: unknown[]) {
    this.handlers.get(event)?.(...args);
  }
  /**
   * As Plivo's SDK 2.2.21 does once a call starts: with `closeProtection` its beforeunload handler
   * only asks the browser to confirm; without it, the handler ends the call.
   */
  private guardUnload() {
    if (typeof window === 'undefined') return;
    (window as unknown as UnloadWindow).onbeforeunload = this.closeProtection
      ? (event) => event.preventDefault()
      : () => this.terminate();
  }
}

function harness(setup: (client: StubClient) => void = () => undefined) {
  let last: StubClient | undefined;
  const options: Record<string, unknown>[] = [];
  class Sdk {
    client: StubClient;
    constructor(opts: Record<string, unknown>) {
      options.push(opts);
      this.client = new StubClient();
      this.client.closeProtection = opts.closeProtection === true;
      setup(this.client);
      last = this.client;
    }
  }
  return {
    loadSdk: async () => Sdk as unknown as PlivoSdkCtor,
    client: () => last as StubClient,
    options,
  };
}

const CRED = { provider: 'plivo' as const, token: 'eyJ.jwt.token' };
const DIAL = {
  callId: 'cl_0123456789abcdef0123456789abcdef',
  to: '+12025550123',
  from: '+12025550110',
  clientState: '0123456789abcdef0123456789abcdef',
};

describe('PlivoVoiceClient', () => {
  it('logs in with the access token, then dials with the client state header', async () => {
    const h = harness();
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk });
    await client.connect(CRED);
    expect(h.client().token).toBe('eyJ.jwt.token');
    expect(h.options[0]).toMatchObject({ permOnClick: true });
    await client.dial(DIAL);
    expect(h.client().call).toHaveBeenCalledWith('+12025550123', {
      [CLIENT_STATE_HEADER]: '0123456789abcdef0123456789abcdef',
    });
  });

  it('keeps the header within the SDK’s rules for custom headers', () => {
    expect(CLIENT_STATE_HEADER.slice('X-PH-'.length)).toMatch(/^[A-Za-z0-9-]{1,19}$/);
    expect(DIAL.clientState).toMatch(/^[a-z0-9A-Z_\-+()%.]{1,120}$/);
  });

  it('refuses another provider’s credential and a failed or silent login', async () => {
    await expect(
      new PlivoVoiceClient({ loadSdk: harness().loadSdk }).connect({
        provider: 'telnyx',
        token: 't',
      }),
    ).rejects.toBeInstanceOf(VoiceError);
    const failed = harness((c) => {
      c.loginResult = 'onLoginFailed';
    });
    await expect(
      new PlivoVoiceClient({ loadSdk: failed.loadSdk }).connect(CRED),
    ).rejects.toMatchObject({
      code: 'connect_failed',
    });
    expect(failed.client().logout).toHaveBeenCalled();
    const silent = harness((c) => {
      c.loginResult = 'never';
    });
    await expect(
      new PlivoVoiceClient({ loadSdk: silent.loadSdk, connectTimeoutMs: 5 }).connect(CRED),
    ).rejects.toMatchObject({ code: 'connect_failed' });
  });

  it('fails a dial the SDK does not place, or one before connect', async () => {
    await expect(new PlivoVoiceClient().dial(DIAL)).rejects.toMatchObject({ code: 'dial_failed' });
    const h = harness((c) => {
      c.accepted = false;
    });
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk });
    await client.connect(CRED);
    await expect(client.dial(DIAL)).rejects.toMatchObject({ code: 'dial_failed' });
  });

  it('answers the ringing call by its id', async () => {
    const h = harness();
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk });
    await client.connect(CRED);
    await expect(client.answer({ callId: 'cl_in', clientState: 'x' })).rejects.toBeInstanceOf(
      VoiceError,
    );
    h.client().emit('onIncomingCall', 'caller@phone.plivo.com', {}, { callUUID: 'uuid-in-1' });
    await client.answer({ callId: 'cl_in', clientState: 'x' });
    expect(h.client().answer).toHaveBeenCalledWith('uuid-in-1', 'reject');
  });

  it('hangs up, mutes and sends digits only for the live call', async () => {
    const h = harness();
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk });
    await client.connect(CRED);
    client.setMuted(true);
    client.sendDigits('1');
    expect(h.client().mute).not.toHaveBeenCalled();
    await client.dial(DIAL);
    client.setMuted(true);
    client.setMuted(false);
    client.sendDigits('12#');
    expect(h.client().mute).toHaveBeenCalledTimes(1);
    expect(h.client().unmute).toHaveBeenCalledTimes(1);
    expect(h.client().sendDtmf.mock.calls.map((c) => c[0])).toEqual(['1', '2', '#']);
    await client.hangup('cl_other');
    expect(h.client().hangup).not.toHaveBeenCalled();
    await client.hangup(DIAL.callId);
    expect(h.client().hangup).toHaveBeenCalledTimes(1);
  });

  it('reports a failed live call and logs out on disconnect', async () => {
    const onError = vi.fn();
    const h = harness();
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk, onError });
    await client.connect(CRED);
    await client.dial(DIAL);
    h.client().emit('onCallFailed', 'Busy');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'dial_failed' }));
    client.disconnect();
    expect(h.client().logout).toHaveBeenCalled();
    expect(h.client().removeAllListeners).toHaveBeenCalledWith('onLogin');
  });
});

describe('PlivoVoiceClient when the page goes away', () => {
  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function onCall() {
    const h = harness();
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk });
    await client.connect(CRED);
    await client.dial(DIAL);
    return { client, sdk: h.client(), options: h.options };
  }

  /** What a browser runs as the page starts to go: the listeners, then the `onbeforeunload` one. */
  function beforeUnload(): Event {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    (window as unknown as UnloadWindow).onbeforeunload?.(event);
    return event;
  }

  it('has the SDK ask on beforeunload instead of hanging up, so Stay keeps the call', async () => {
    const { sdk, options } = await onCall();
    expect(options[0]).toMatchObject({ closeProtection: true });
    const event = beforeUnload();
    // The browser asks whether to leave, and nothing has ended the call.
    expect(event.defaultPrevented).toBe(true);
    expect(sdk.terminate).not.toHaveBeenCalled();
    expect(sdk.hangup).not.toHaveBeenCalled();
  });

  it('hangs up the live call once the page really goes', async () => {
    const onCallEnded = vi.fn();
    const h = harness();
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk, onCallEnded });
    await client.connect(CRED);
    await client.dial(DIAL);
    window.dispatchEvent(new Event('pagehide'));
    expect(h.client().hangup).toHaveBeenCalledTimes(1);
    // The SDK's own end event, if it still comes, names no call of ours.
    h.client().emit('onCallTerminated');
    expect(onCallEnded).not.toHaveBeenCalled();
  });

  it('leaves a call ringing in from outside to the SDK', async () => {
    const h = harness();
    const client = new PlivoVoiceClient({ loadSdk: h.loadSdk });
    await client.connect(CRED);
    h.client().emit('onIncomingCall', '+12025550123', {}, { callUUID: 'uuid-1' });
    window.dispatchEvent(new Event('pagehide'));
    expect(h.client().hangup).not.toHaveBeenCalled();
    expect(h.client().reject).not.toHaveBeenCalled();
  });

  it('does nothing once disconnected', async () => {
    const { client, sdk } = await onCall();
    client.disconnect();
    window.dispatchEvent(new Event('pagehide'));
    expect(sdk.hangup).not.toHaveBeenCalled();
  });
});
