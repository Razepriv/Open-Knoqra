import { useSyncExternalStore } from 'react';

/**
 * Whether this tab is dialing, or has a call it dialed or answered that reloading or leaving the
 * page would end: from the dial until the server's record of the call ends, or until this tab's leg
 * of a connected call ends. A call hung up here before anyone answered counts until its record
 * ends, for the cancel that may follow. A call this tab only shows (taken over from the mobile app
 * or another tab) does not count: its line is elsewhere. The call session keeps it current;
 * anything that offers a reload reads it. A small store of its own, so a reader does not load the
 * call code.
 *
 * While it is set, the browser asks before the page unloads: F5, closing the tab, or the router's
 * own reload when a deploy removed a page's code. Stay keeps the page and its call with every
 * provider: Telnyx's and Plivo's SDKs are set not to hang up on beforeunload, and the voice clients
 * hang up on pagehide, once the page really goes (lib/voice). Plivo's SDK also asks by itself while
 * a call rings in, so a reload the Desk starts then can be answered Stay too (RouteErrorScreen).
 */
let inProgress = false;
/** Whether a call was in progress at any point since the user last opened a page. */
let callSincePageOpened = false;
/** Whether a call is ringing in for the signed-in user now. */
let ringing = false;
const listeners = new Set<() => void>();

function askBeforeLeaving(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // Older Chrome and Safari ask only when returnValue is set.
  event.returnValue = true;
}

export function setCallInProgress(value: boolean): void {
  if (value === inProgress) return;
  inProgress = value;
  if (value) callSincePageOpened = true;
  if (typeof window !== 'undefined') {
    if (value) window.addEventListener('beforeunload', askBeforeLeaving);
    else window.removeEventListener('beforeunload', askBeforeLeaving);
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether this tab has a call of its own in progress, or is dialing one, now. */
export function isCallInProgress(): boolean {
  return inProgress;
}

/** The same, kept current in a component. */
export function useCallInProgress(): boolean {
  return useSyncExternalStore(subscribe, isCallInProgress, () => false);
}

/**
 * The router calls this as the user opens another page (main.tsx). A page whose code cannot load
 * may reload by itself only if it was opened with no call in progress and none has run since: the
 * page on screen during a call can fail as the call ends, and a reload then would take the call's
 * outcome prompt with it (RouteErrorScreen).
 */
export function notePageOpened(): void {
  callSincePageOpened = inProgress;
}

/** Whether this tab had a call in progress at any point since the page on screen was opened. */
export function hadCallSincePageOpened(): boolean {
  return callSincePageOpened;
}

/**
 * The call session sets this while a call rings in. It adds no prompt, but a page whose code
 * cannot load does not reload by itself meanwhile (RouteErrorScreen): the reload would drop this
 * tab's ringing leg, and Plivo's SDK asks before it anyway.
 */
export function setCallRinging(value: boolean): void {
  ringing = value;
}

/** Whether a call is ringing in now. */
export function isCallRinging(): boolean {
  return ringing;
}
