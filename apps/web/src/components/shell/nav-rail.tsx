import { shellLayout } from '@knoqra/ui';
import * as Dialog from '@radix-ui/react-dialog';
import { Link, useRouterState } from '@tanstack/react-router';
import { Ellipsis, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { extensionNavItems } from '../../extensions';
import { useMissedCount } from '../../lib/missed-calls';
import {
  isNavActive,
  NAV_ITEMS,
  type NavItem,
  SETTINGS_ITEM,
  WIDE_NAV_ITEMS,
} from '../../lib/nav-items';
import { dialogOverlay, focusRing, iconPill } from '../../lib/ui-classes';
import { RAIL_COLUMN_QUERY, useMediaQuery } from '../../lib/use-media-query';
import { BrandMark } from '../brand';

/** A rail circle: 44px, 46px from 640px up (the bar shrinks them a little below 360px). */
const railCircle = `relative flex size-11 shrink-0 items-center justify-center rounded-full border border-[color:var(--pillBorder)] text-[color:var(--text)] sm:size-[46px] ${focusRing}`;
const railFill = (active: boolean) =>
  active
    ? 'bg-[color:var(--pressed)] [box-shadow:var(--pressedShadow)]'
    : 'bg-[color:var(--pill)] [box-shadow:var(--pillShadow)]';

function RailLink({
  item,
  pathname,
  badge = 0,
  className = '',
}: {
  item: NavItem;
  pathname: string;
  /** A count on the corner, such as the missed calls on Calls. */
  badge?: number;
  className?: string;
}) {
  const active = isNavActive(pathname, item);
  const label = badge > 0 ? `${item.label}, ${badge} missed` : item.label;
  const Icon = item.icon;
  return (
    <Link
      to={item.to}
      aria-label={label}
      title={label}
      aria-current={active ? 'page' : undefined}
      className={`${railCircle} ${railFill(active)} ${className}`}
    >
      <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
      {badge > 0 ? (
        <span
          aria-hidden="true"
          className="absolute -top-1 -right-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[9px] bg-[color:var(--accent)] px-[5px] font-[family-name:var(--font-mono)] font-semibold text-[10.5px] text-[color:var(--on-accent)] leading-none"
        >
          {badge > 9 ? '9+' : badge}
        </span>
      ) : null}
    </Link>
  );
}

/**
 * The bar's last place below 1024px: a button that opens a sheet with the pages that do not fit
 * (the power dialer, an edition's own) and Settings (which is also in the account menu). The bar keeps seven
 * items, the most a 320px phone fits at a reachable size. From 1024px the column shows them all.
 */
function MoreButton({ items, pathname }: { items: readonly NavItem[]; pathname: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const here = items.some((item) => isNavActive(pathname, item));
  // The column has no More: a sheet left open as the window grows would float over it.
  const column = useMediaQuery(RAIL_COLUMN_QUERY);
  useEffect(() => {
    if (column) setOpen(false);
  }, [column]);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        ref={trigger}
        aria-label="More"
        title="More"
        className={`${railCircle} ${railFill(here)} cursor-pointer lg:hidden`}
      >
        <Ellipsis size={19} strokeWidth={1.75} aria-hidden="true" />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlay} />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            // Closed by the window growing into the column, which hides More: focus would drop to
            // the page. It goes to the column's link for this page instead, or to Settings.
            if (!column) return;
            const nav = trigger.current?.closest('nav');
            const target =
              nav?.querySelector<HTMLElement>('a[aria-current="page"]') ??
              nav?.querySelector<HTMLElement>(`a[href="${SETTINGS_ITEM.to}"]`);
            if (!target) return;
            event.preventDefault();
            target.focus();
          }}
          className="fixed inset-x-2 bottom-2 z-50 flex max-h-[calc(100dvh-1rem)] flex-col gap-2 overflow-y-auto rounded-[28px] border border-[color:var(--panelBorder)] bg-[color:var(--shell)] p-3 text-[color:var(--text)] [box-shadow:var(--shadow-drawer)] sm:inset-x-auto sm:right-4 sm:w-[340px]"
        >
          <div className="flex items-center justify-between gap-2 pl-2">
            <Dialog.Title className="font-[family-name:var(--font-display)] text-[20px] tracking-[-0.02em]">
              More
            </Dialog.Title>
            <Dialog.Close aria-label="Close More" className={`${iconPill} size-11`}>
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </Dialog.Close>
          </div>
          <ul className="flex flex-col gap-1">
            {items.map((item) => {
              const active = isNavActive(pathname, item);
              const Icon = item.icon;
              return (
                <li key={item.to}>
                  <Link
                    to={item.to}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setOpen(false)}
                    className={`flex min-h-11 items-center gap-3 rounded-full px-4 py-2 text-[15px] ${focusRing} ${
                      active
                        ? 'bg-[color:var(--pressed)] [box-shadow:var(--pressedShadow)]'
                        : 'hover:bg-[color:var(--pill)]'
                    }`}
                  >
                    <Icon size={19} strokeWidth={1.75} aria-hidden="true" />
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * The Desk's pill rail: a column at 1024px and up, a bar along the bottom below that.
 *
 * The bottom bar holds seven items, the most a 320px phone fits at a reachable size: six core pages
 * and More, a sheet with the other pages (the power dialer, an edition's own) and Settings. From 1024px the column shows every page and Settings, and no More.
 *
 * At 1024px and up the column is sticky and one viewport tall (the page's 24px padding plus the
 * shell's 16px, top and bottom), not stretched to the page: its spacers would otherwise push the
 * lower links down whenever the page grows after load, a layout shift on every long page.
 */
export function NavRail() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const missed = useMissedCount(pathname === '/calls');
  const widePages = [...WIDE_NAV_ITEMS, ...extensionNavItems()];
  return (
    <nav aria-label="Primary" className={shellLayout.rail}>
      <span className="hidden lg:flex">
        <BrandMark />
      </span>
      <span className="hidden flex-1 lg:block" />
      {NAV_ITEMS.map((item) => (
        <RailLink
          key={item.to}
          item={item}
          pathname={pathname}
          badge={item.to === '/calls' ? missed : 0}
        />
      ))}
      {widePages.map((item) => (
        <RailLink key={item.to} item={item} pathname={pathname} className="max-lg:hidden" />
      ))}
      <span className="hidden flex-1 lg:block" />
      <RailLink item={SETTINGS_ITEM} pathname={pathname} className="max-lg:hidden" />
      <MoreButton items={[...widePages, SETTINGS_ITEM]} pathname={pathname} />
    </nav>
  );
}
