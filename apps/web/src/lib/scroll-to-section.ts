/** How long to wait for a section whose code is still loading before giving up. */
export const SECTION_WAIT_MS = 5000;
/** How long after a jump the page keeps the target in place while sections above it grow. */
export const SECTION_RECHECK_MS = 5000;
/** A target this far (px) from the top edge after the jump has been pushed off by content above. */
const OFF_BY = 30;

/**
 * Scrolls to the element with `id` (a settings section named by the address, like `#billing`) and
 * returns a function that stops everything this started.
 *
 * - If the element is not there yet (its code loads on demand, so it renders after the page), the
 *   document is watched for up to SECTION_WAIT_MS and the jump happens the moment it appears.
 * - For SECTION_RECHECK_MS after the jump, whenever the page grows (sections above load later, and
 *   a phone browser does not keep the place) and pushes the target away, it jumps again.
 * - A wheel, touch, key press or click means the person took over: nothing more is done.
 * - `onDone` runs once the element was found, so the caller marks the address as handled only then.
 */
export function scrollToSection(id: string, onDone: () => void): () => void {
  let stopped = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let observer: MutationObserver | null = null;
  let resize: ResizeObserver | null = null;
  const events = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

  const stop = () => {
    stopped = true;
    observer?.disconnect();
    resize?.disconnect();
    for (const timer of timers) clearTimeout(timer);
    for (const name of events) window.removeEventListener(name, stop);
  };
  for (const name of events) window.addEventListener(name, stop, { passive: true });

  const jump = (): boolean => {
    const target = document.getElementById(id);
    if (!target) return false;
    onDone();
    observer?.disconnect();
    target.scrollIntoView();
    const realign = () => {
      if (stopped) return;
      const again = document.getElementById(id);
      if (again && Math.abs(again.getBoundingClientRect().top) > OFF_BY) again.scrollIntoView();
    };
    // Growth above the target moves it without the page being scrolled: watch the page's height.
    if (typeof ResizeObserver === 'function') {
      resize = new ResizeObserver(realign);
      resize.observe(document.body);
    }
    timers.push(setTimeout(realign, 800), setTimeout(stop, SECTION_RECHECK_MS));
    return true;
  };

  if (!jump()) {
    observer = new MutationObserver(() => {
      if (!stopped) jump();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    timers.push(setTimeout(stop, SECTION_WAIT_MS));
  }
  return stop;
}
