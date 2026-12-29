// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECTION_RECHECK_MS, SECTION_WAIT_MS, scrollToSection } from './scroll-to-section';

const scrolled = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  scrolled.mockReset();
  Element.prototype.scrollIntoView = function scroll(this: Element) {
    scrolled(this.id);
  };
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const addSection = (id: string, top = 0) => {
  const section = document.createElement('section');
  section.id = id;
  section.getBoundingClientRect = () => ({ top }) as DOMRect;
  document.body.append(section);
  return section;
};

describe('scrollToSection', () => {
  it('scrolls at once to a section that is already drawn, and says it is done', () => {
    addSection('billing');
    const done = vi.fn();
    scrollToSection('billing', done);
    expect(scrolled).toHaveBeenCalledWith('billing');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('waits for a section that loads later, and scrolls when it appears', async () => {
    const done = vi.fn();
    scrollToSection('billing', done);
    expect(scrolled).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    addSection('billing');
    await vi.advanceTimersByTimeAsync(0);
    expect(scrolled).toHaveBeenCalledWith('billing');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('gives up after the wait, never calling done', async () => {
    const done = vi.fn();
    scrollToSection('billing', done);
    await vi.advanceTimersByTimeAsync(SECTION_WAIT_MS + 10);
    addSection('billing');
    await vi.advanceTimersByTimeAsync(0);
    expect(scrolled).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
  });

  it.each(['wheel', 'touchmove', 'keydown', 'pointerdown'])(
    'does not jump after a %s, so it never fights the person scrolling',
    async (name) => {
      scrollToSection('billing', vi.fn());
      window.dispatchEvent(new Event(name));
      addSection('billing');
      await vi.advanceTimersByTimeAsync(0);
      expect(scrolled).not.toHaveBeenCalled();
    },
  );

  it('checks once more after a moment, and jumps again if sections above pushed it down', async () => {
    const section = addSection('billing', 0);
    scrollToSection('billing', vi.fn());
    expect(scrolled).toHaveBeenCalledTimes(1);
    section.getBoundingClientRect = () => ({ top: 420 }) as DOMRect;
    await vi.advanceTimersByTimeAsync(SECTION_RECHECK_MS + 10);
    expect(scrolled).toHaveBeenCalledTimes(2);
  });

  it('leaves it alone at the recheck when it is where it should be', async () => {
    addSection('billing', 24);
    scrollToSection('billing', vi.fn());
    await vi.advanceTimersByTimeAsync(SECTION_RECHECK_MS + 10);
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it('leaves it alone at the recheck when the person scrolled in between', async () => {
    const section = addSection('billing', 0);
    scrollToSection('billing', vi.fn());
    section.getBoundingClientRect = () => ({ top: 420 }) as DOMRect;
    window.dispatchEvent(new Event('touchmove'));
    await vi.advanceTimersByTimeAsync(SECTION_RECHECK_MS + 10);
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it('stops everything when the returned function is called', async () => {
    const stop = scrollToSection('billing', vi.fn());
    stop();
    addSection('billing');
    await vi.advanceTimersByTimeAsync(0);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('keeps the target in place when the page grows long after the jump', async () => {
    let grew: () => void = () => {};
    class FakeResizeObserver {
      constructor(callback: () => void) {
        grew = callback;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    try {
      const section = addSection('billing', 0);
      scrollToSection('billing', vi.fn());
      await vi.advanceTimersByTimeAsync(2000);
      section.getBoundingClientRect = () => ({ top: 300 }) as DOMRect;
      grew();
      expect(scrolled).toHaveBeenCalledTimes(2);
      // After the window closes, nothing more happens.
      await vi.advanceTimersByTimeAsync(SECTION_RECHECK_MS);
      grew();
      expect(scrolled).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
