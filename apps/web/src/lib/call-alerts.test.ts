// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disableCallNotifications,
  dismissNotificationPrompt,
  enableCallNotifications,
  INCOMING_TITLE,
  incomingNotificationTitle,
  useIncomingNotification,
  useIncomingRingtone,
  useNotificationPrompt,
  useTitleAlert,
} from './call-alerts';
import { RINGTONE_URL } from './call-sounds';
import { setPageTitle } from './page-title';

const shown: {
  title: string;
  options: { body: string };
  close: ReturnType<typeof vi.fn>;
  onclick: (() => void) | null;
}[] = [];

/** Puts the tab in the background (or back in front) and tells the page, as a browser does. */
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

function stubNotification(permission: NotificationPermission) {
  class Fake {
    static permission = permission;
    static requestPermission = vi.fn(async () => {
      Fake.permission = 'granted';
      return 'granted' as NotificationPermission;
    });
    onclick: (() => void) | null = null;
    close = vi.fn();
    constructor(
      readonly title: string,
      readonly options: { body: string },
    ) {
      shown.push(this);
    }
  }
  vi.stubGlobal('Notification', Fake);
  return Fake;
}

const store = new Map<string, string>();

beforeEach(() => {
  shown.length = 0;
  store.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  });
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document, 'hidden');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the tab title alert', () => {
  it('flashes Incoming call while ringing and puts the title back after', () => {
    setPageTitle('Calls');
    const { rerender } = renderHook(({ ringing }) => useTitleAlert(ringing), {
      initialProps: { ringing: true },
    });
    expect(document.title).toBe(INCOMING_TITLE);
    vi.advanceTimersByTime(1_000);
    expect(document.title).toBe('Calls · KNOQRA');
    vi.advanceTimersByTime(1_000);
    expect(document.title).toBe(INCOMING_TITLE);
    rerender({ ringing: false });
    expect(document.title).toBe('Calls · KNOQRA');
  });

  it("puts back the title of the page moved to while it rang, not the first page's", () => {
    setPageTitle('Calls');
    const { rerender } = renderHook(({ ringing }) => useTitleAlert(ringing), {
      initialProps: { ringing: true },
    });
    expect(document.title).toBe(INCOMING_TITLE);
    // The person opens Inbox while the call rings: the root route sets its title.
    setPageTitle('Inbox');
    vi.advanceTimersByTime(1_000);
    expect(document.title).toBe('Inbox · KNOQRA');
    vi.advanceTimersByTime(1_000);
    expect(document.title).toBe(INCOMING_TITLE);
    rerender({ ringing: false });
    expect(document.title).toBe('Inbox · KNOQRA');
  });
});

describe('the desktop notification', () => {
  it('asks permission when the setting is turned on, and stores the choice', async () => {
    const Fake = stubNotification('default');
    expect(await enableCallNotifications()).toBe('granted');
    expect(Fake.requestPermission).toHaveBeenCalledTimes(1);
    expect(store.get('knoqra.callNotifications') ?? null).toBe('on');
  });

  it('stays off when the browser says no', async () => {
    stubNotification('denied');
    expect(await enableCallNotifications()).toBe('denied');
    expect(store.get('knoqra.callNotifications') ?? null).toBeNull();
  });

  it('shows one notification while a call rings in a background tab, and closes it after', async () => {
    stubNotification('default');
    await enableCallNotifications();
    setHidden(true);
    const { rerender } = renderHook(({ ringing }) => useIncomingNotification(ringing, 'Ada'), {
      initialProps: { ringing: true },
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toBe('Incoming call from Ada');
    // The call is answered elsewhere, declined or ended: the ringing stops and the pop-up goes.
    rerender({ ringing: false });
    expect(shown[0]?.close).toHaveBeenCalled();
  });

  it('shows nothing while the tab is in front: the dialog is there', async () => {
    stubNotification('granted');
    setHidden(false);
    renderHook(() => useIncomingNotification(true, 'Ada'));
    expect(shown).toHaveLength(0);
  });

  it('shows it when the tab goes to the background mid-ring, and closes it on return', () => {
    stubNotification('granted');
    setHidden(false);
    renderHook(() => useIncomingNotification(true, 'Ada'));
    expect(shown).toHaveLength(0);
    act(() => setHidden(true));
    expect(shown).toHaveLength(1);
    act(() => setHidden(false));
    expect(shown[0]?.close).toHaveBeenCalled();
  });

  it('opens the dialog when the notification is clicked', () => {
    stubNotification('granted');
    setHidden(true);
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    const onOpen = vi.fn();
    renderHook(() => useIncomingNotification(true, '+1 202 555 0142', onOpen));
    shown[0]?.onclick?.();
    expect(focus).toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(shown[0]?.close).toHaveBeenCalled();
  });

  it('works without ever turning the Settings switch on: allowing it is the opt-in', () => {
    stubNotification('granted');
    setHidden(true);
    renderHook(() => useIncomingNotification(true, 'Ada'));
    expect(shown).toHaveLength(1);
  });

  it('names a caller who shows no number with the plain title', () => {
    expect(incomingNotificationTitle('')).toBe(INCOMING_TITLE);
    expect(incomingNotificationTitle('Ada')).toBe('Incoming call from Ada');
  });

  it('shows nothing when the setting is off', async () => {
    stubNotification('granted');
    disableCallNotifications();
    setHidden(true);
    renderHook(() => useIncomingNotification(true, 'Ada'));
    expect(shown).toHaveLength(0);
  });
});

describe('the ringtone in a background tab', () => {
  function sdkRingtone(paused: boolean, play: () => Promise<void>) {
    const element = document.createElement('audio');
    element.id = '_ringtone';
    Object.defineProperty(element, 'paused', { configurable: true, get: () => paused });
    element.play = vi.fn(play);
    document.body.appendChild(element);
    return element;
  }

  afterEach(() => {
    document.getElementById('_ringtone')?.remove();
  });

  it('starts the SDK ring again when the browser refused it in the background', async () => {
    setHidden(true);
    const element = sdkRingtone(true, async () => undefined);
    renderHook(() => useIncomingRingtone(true));
    expect(element.play).toHaveBeenCalledTimes(1);
  });

  it('does not start a second sound while the SDK ring is playing', () => {
    setHidden(true);
    const element = sdkRingtone(false, async () => undefined);
    renderHook(() => useIncomingRingtone(true));
    vi.advanceTimersByTime(1_000);
    expect(element.play).not.toHaveBeenCalled();
  });

  it('rings with its own tone when the SDK made none, and stops it when the call ends', () => {
    setHidden(true);
    const played: { src: string; pause: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal(
      'Audio',
      class {
        loop = false;
        currentTime = 0;
        pause = vi.fn();
        play = vi.fn(async () => undefined);
        constructor(readonly src: string) {
          played.push(this);
        }
      },
    );
    const { rerender } = renderHook(({ ringing }) => useIncomingRingtone(ringing), {
      initialProps: { ringing: true },
    });
    expect(played[0]?.src).toBe(RINGTONE_URL);
    rerender({ ringing: false });
    expect(played[0]?.pause).toHaveBeenCalled();
  });

  it('retries on the first click anywhere when the browser blocks the sound', async () => {
    setHidden(true);
    let blocked = true;
    const element = sdkRingtone(true, async () => {
      if (blocked) throw new DOMException('blocked', 'NotAllowedError');
    });
    renderHook(() => useIncomingRingtone(true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(element.play).toHaveBeenCalledTimes(1);
    blocked = false;
    await act(async () => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(element.play).toHaveBeenCalledTimes(2);
  });

  it('is silent while the tab is in front (the dialog and the SDK handle it)', () => {
    setHidden(false);
    const element = sdkRingtone(true, async () => undefined);
    renderHook(() => useIncomingRingtone(true));
    expect(element.play).not.toHaveBeenCalled();
  });
});

describe('the permission prompt card', () => {
  it('shows only while the browser can still ask, and never after it was answered', () => {
    stubNotification('default');
    const { result } = renderHook(() => useNotificationPrompt());
    expect(result.current).toBe(true);
    act(() => dismissNotificationPrompt());
    expect(result.current).toBe(false);
  });

  it('is not shown when permission is granted, denied or unsupported', () => {
    for (const permission of ['granted', 'denied'] as const) {
      stubNotification(permission);
      const { result, unmount } = renderHook(() => useNotificationPrompt());
      expect(result.current).toBe(false);
      unmount();
    }
    vi.stubGlobal('Notification', undefined);
    const { result } = renderHook(() => useNotificationPrompt());
    expect(result.current).toBe(false);
  });

  it('does not ask the browser for permission by itself', () => {
    const Fake = stubNotification('default');
    renderHook(() => useNotificationPrompt());
    expect(Fake.requestPermission).not.toHaveBeenCalled();
  });
});
