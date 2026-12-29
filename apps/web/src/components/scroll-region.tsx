import { type ReactNode, useEffect, useRef, useState } from 'react';

/** The right edge fades while more of the table is out of view to the right. */
const MORE_TO_THE_RIGHT =
  '[mask-image:linear-gradient(to_right,#000_calc(100%_-_48px),transparent)] [-webkit-mask-image:linear-gradient(to_right,#000_calc(100%_-_48px),transparent)]';

/**
 * Keyboard focus, in the Desk's ring colour, drawn inside the box: the fade's mask paints only the
 * border box, so a ring outside it would be cut away. The fade lifts while the box has keyboard
 * focus, so the ring shows whole even before the table is scrolled to the end.
 */
const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-[color:var(--line)] focus-visible:outline-offset-[-2px] focus-visible:[mask-image:none] focus-visible:[-webkit-mask-image:none]';

/**
 * A box that scrolls sideways (a wide table). Keyboard users can only scroll it if it can take
 * focus, and a focusable region needs a name that says what it holds. On a narrow screen, where
 * the table is wider than the box, its right edge fades until it is scrolled to the end, so the
 * columns out of view read as more to see, not as a table cut off.
 */
export function ScrollRegion({
  label,
  className = '',
  children,
}: {
  label: string;
  /** Spacing for the box itself (its margin and padding). */
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    const update = () => setMore(box.scrollLeft + box.clientWidth < box.scrollWidth - 1);
    update();
    box.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(box);
    if (box.firstElementChild) observer?.observe(box.firstElementChild);
    return () => {
      box.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, []);
  return (
    <section
      ref={ref}
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be keyboard reachable
      tabIndex={0}
      className={`overflow-x-auto ${FOCUS_RING} ${className} ${more ? MORE_TO_THE_RIGHT : ''}`}
    >
      {children}
    </section>
  );
}
