import { useEffect, useRef, useSyncExternalStore } from 'react';
import { RINGTONE_URL, reportRingBlocked } from './call-sounds';
import { pageTitleNow } from './page-title';
import { warn } from './warn';

/** What the tab title says, and the desktop notification's title, while a call rings. */
export const INCOMING_TITLE = 'Incoming call';
const TITLE_FLASH_MS = 1_000;

/**
 * While `ringing`, the tab title flashes between "Incoming call" and the page's own title, so a
 * call is noticed from another tab. The title is put back when the ringing stops. The page's title
 * is read each time (lib/page-title.ts), so moving to another page while it rings puts back that
 * page's title, not the one open when the call came in.
 */
export function useTitleAlert(ringing: boolean): void {
  useEffect(() => {
    if (!ringing || typeof document === 'undefined') return;
    let shown = false;
    const flip = () => {
      shown = !shown;
      document.title = shown ? INCOMING_TITLE : pageTitleNow();
    };
    flip();
    const id = setInterval(flip, TITLE_FLASH_MS);
    return () => {
      clearInterval(id);
      document.title = pageTitleNow();
    };
  }, [ringing]);
}

// --- Desktop notification (the in-page Notification API: no push service, no Firebase) --------

const STORAGE_KEY = 'knoqra.callNotifications';
const listeners = new Set<() => void>();

export type NotificationSupport = 'unsupported' | 'denied' | 'default' | 'granted';

/** What the browser says about showing notifications from this page. */
export function notificationSupport(): NotificationSupport {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

function stored(): 'on' | 'off' | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === 'on' || value === 'off' ? value : null;
  } catch {
    return null;
  }
}

function store(on: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off');
  } catch {
    // Storage is blocked: the choice lasts until the page closes only.
  }
  for (const listener of listeners) listener();
}

/**
 * Whether a ringing call shows a desktop notification: the browser allows it and the person did
 * not turn it off in Settings. Allowing it (from the prompt card or the Settings toggle) is the
 * opt-in; only an explicit "off" in Settings keeps it quiet afterwards.
 */
export function callNotificationsOn(): boolean {
  return stored() !== 'off' && notificationSupport() === 'granted';
}

/**
 * Turns call notifications on: asks the browser's permission if it has not been given. Returns the
 * permission the browser ended on; the setting is on only when that is "granted".
 */
export async function enableCallNotifications(): Promise<NotificationSupport> {
  const support = notificationSupport();
  if (support === 'unsupported' || support === 'denied') return support;
  let result: NotificationSupport = support;
  if (support === 'default') {
    try {
      result = await Notification.requestPermission();
    } catch {
      result = 'denied';
    }
  }
  store(result === 'granted');
  return result;
}

export function disableCallNotifications(): void {
  store(false);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The setting for the Settings toggle, with the browser's permission beside it. */
export function useCallNotifications(): { on: boolean; support: NotificationSupport } {
  const on = useSyncExternalStore(subscribe, callNotificationsOn, () => false);
  const support = useSyncExternalStore(subscribe, notificationSupport, () => 'unsupported');
  return { on, support: support as NotificationSupport };
}

// --- The tab is in the background -----------------------------------------------------------

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

/** True while this tab is not the one in front (another tab, a minimized or covered window). */
export function useTabHidden(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.hidden,
    () => false,
  );
}

/** The notification's title: "Incoming call from <name or number>". */
export function incomingNotificationTitle(who: string): string {
  return who.trim() === '' ? INCOMING_TITLE : `${INCOMING_TITLE} from ${who}`;
}

/**
 * While a call rings and this tab is in the background, shows one system notification (the
 * browser lets a page do this without a service worker or a push service). Clicking it brings the
 * tab to the front and calls `onOpen`, which opens the incoming dialog. It closes when the ringing
 * stops (answered here or elsewhere, declined, ended) and when the tab comes back to the front.
 * `who` is the caller's name or number. Needs permission (see the prompt card and Settings).
 */
export function useIncomingNotification(ringing: boolean, who: string, onOpen?: () => void): void {
  const hidden = useTabHidden();
  const open = useRef(onOpen);
  open.current = onOpen;
  useEffect(() => {
    if (!ringing || !hidden || !callNotificationsOn()) return;
    let shown: Notification | null = null;
    try {
      shown = new Notification(incomingNotificationTitle(who), {
        body: 'Open KNOQRA to answer.',
        tag: 'incoming-call',
        requireInteraction: true,
      });
      shown.onclick = () => {
        window.focus();
        open.current?.();
        shown?.close();
      };
    } catch (error) {
      // Some browsers only allow notifications through a service worker: the dialog still rings.
      warn('Could not show the incoming call notification.', {
        error: error instanceof Error ? error.name : null,
      });
    }
    return () => shown?.close();
  }, [ringing, hidden, who]);
}

// --- The ringtone in a background tab ---------------------------------------------------------

/** The element the phone SDK rings through (it adds it to the page when a call comes in). */
const SDK_RINGTONE_ID = '_ringtone';
const RING_RECHECK_MS = 600;

/**
 * While a call rings and this tab is in the background, makes sure the ringtone is playing. The
 * SDK starts its own ring when the invite arrives and ignores a refusal from the browser, so a
 * ring that was refused is started again here (on the SDK's own element, so the two never sound
 * together), or with the Desk's own tone when the SDK made none. If the browser still refuses
 * (no click on this page yet), the "Turn on call sounds" chip is raised and the first click or key
 * press anywhere tries again. The ring stops when the call is answered, declined or ends.
 */
export function useIncomingRingtone(ringing: boolean): void {
  const hidden = useTabHidden();
  useEffect(() => {
    if (!ringing || !hidden || typeof document === 'undefined') return;
    let own: HTMLAudioElement | null = null;
    let cancelled = false;
    const removeGestureRetry: (() => void)[] = [];
    const start = (): Promise<void> => {
      const sdk = document.getElementById(SDK_RINGTONE_ID);
      if (sdk instanceof HTMLAudioElement) {
        if (!sdk.paused) return Promise.resolve();
        return sdk.play();
      }
      if (typeof Audio === 'undefined') return Promise.resolve();
      own ??= new Audio(RINGTONE_URL);
      own.loop = true;
      return own.play();
    };
    const attempt = () => {
      let result: Promise<void>;
      try {
        result = start();
      } catch {
        return;
      }
      Promise.resolve(result).catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          reportRingBlocked();
          const retry = () => {
            if (!cancelled) attempt();
          };
          window.addEventListener('pointerdown', retry, { capture: true, once: true });
          window.addEventListener('keydown', retry, { capture: true, once: true });
          removeGestureRetry.push(() => {
            window.removeEventListener('pointerdown', retry, { capture: true });
            window.removeEventListener('keydown', retry, { capture: true });
          });
        }
      });
    };
    attempt();
    // The SDK's own play() settles a moment later: look again, so a refusal it swallowed is caught.
    const recheck = setTimeout(attempt, RING_RECHECK_MS);
    return () => {
      cancelled = true;
      clearTimeout(recheck);
      for (const remove of removeGestureRetry) remove();
      if (own) {
        own.pause();
        own.currentTime = 0;
      }
    };
  }, [ringing, hidden]);
}

// --- The one-time prompt card ----------------------------------------------------------------

const PROMPT_KEY = 'knoqra.callNotificationsPrompt';

function promptDismissed(): boolean {
  try {
    return localStorage.getItem(PROMPT_KEY) === 'done';
  } catch {
    return false;
  }
}

/** Remembers that the card was answered (Allow or Not now), so it never comes back. */
export function dismissNotificationPrompt(): void {
  try {
    localStorage.setItem(PROMPT_KEY, 'done');
  } catch {
    // Storage is blocked: the card stays away until the page closes.
  }
  for (const listener of listeners) listener();
}

/**
 * Whether to show the one-time card that asks to allow call notifications: the browser can ask
 * (permission is still "default") and the card was not answered before. The card's Allow button is
 * the click the browser needs for `Notification.requestPermission()`; nothing asks on page load.
 */
export function useNotificationPrompt(): boolean {
  const support = useSyncExternalStore(subscribe, notificationSupport, () => 'unsupported');
  const done = useSyncExternalStore(subscribe, promptDismissed, () => true);
  return support === 'default' && !done;
}
