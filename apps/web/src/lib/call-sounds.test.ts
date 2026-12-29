// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { soundsMayBeBlocked, useSoundsBlocked } from './call-sounds';

function setActivation(hasBeenActive: boolean | undefined) {
  Object.defineProperty(navigator, 'userActivation', {
    configurable: true,
    value: hasBeenActive === undefined ? undefined : { hasBeenActive },
  });
}

afterEach(() => {
  cleanup();
  setActivation(undefined);
  vi.restoreAllMocks();
});

describe('call sounds and the browser autoplay rule', () => {
  it('may be blocked until the page has had a click or key press', () => {
    setActivation(false);
    expect(soundsMayBeBlocked()).toBe(true);
    setActivation(true);
    expect(soundsMayBeBlocked()).toBe(false);
  });

  it('never claims to be blocked in a browser that cannot say', () => {
    setActivation(undefined);
    expect(soundsMayBeBlocked()).toBe(false);
  });

  it('clears on the first click anywhere on the page', () => {
    setActivation(false);
    const { result } = renderHook(() => useSoundsBlocked());
    expect(result.current.blocked).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(result.current.blocked).toBe(false);
  });

  it('clears when the chip unlocks sound by playing a silent clip', async () => {
    setActivation(false);
    const play = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      'Audio',
      class {
        volume = 1;
        play = play;
        pause = vi.fn();
      },
    );
    const { result } = renderHook(() => useSoundsBlocked());
    await act(async () => {
      result.current.unlock();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(play).toHaveBeenCalledTimes(1);
    expect(result.current.blocked).toBe(false);
    vi.unstubAllGlobals();
  });
});
