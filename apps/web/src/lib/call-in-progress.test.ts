// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { hadCallSincePageOpened, notePageOpened, setCallInProgress } from './call-in-progress';

/** Whether the browser would ask before the page unloads. */
function asks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  setCallInProgress(false);
  notePageOpened();
});

describe('setCallInProgress', () => {
  it('has the browser ask before the page unloads while a call is in progress, and only then', () => {
    expect(asks()).toBe(false);
    setCallInProgress(true);
    expect(asks()).toBe(true);
    setCallInProgress(true);
    setCallInProgress(false);
    expect(asks()).toBe(false);
  });
});

describe('hadCallSincePageOpened', () => {
  it('holds from a call until the next page opened with no call in progress', () => {
    expect(hadCallSincePageOpened()).toBe(false);
    setCallInProgress(true);
    // A page opened during the call.
    notePageOpened();
    expect(hadCallSincePageOpened()).toBe(true);
    setCallInProgress(false);
    expect(hadCallSincePageOpened()).toBe(true);
    // The next page, after the call.
    notePageOpened();
    expect(hadCallSincePageOpened()).toBe(false);
  });
});
