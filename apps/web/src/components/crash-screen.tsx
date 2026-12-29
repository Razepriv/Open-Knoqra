import { Button, ButtonLink, Panel } from '@knoqra/ui';
import { type ErrorComponentProps, Link, useMatch, useRouter } from '@tanstack/react-router';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { hadCallSincePageOpened, isCallRinging, useCallInProgress } from '../lib/call-in-progress';
import { isLoadError, markReloadFor, mayReloadFor, reloadPage } from '../lib/load-error';
import { reportError } from '../lib/observability/sentry';
import { RoutePending } from './skeletons/shell-skeleton';

export const CRASH_COPY = {
  eyebrow: 'Something broke',
  title: 'This page hit a problem.',
  body: 'It has been noted. Try again, or go back to your desk.',
  retry: 'Try again',
  home: 'Back to your desk',
} as const;

/** A page whose code could not load: usually KNOQRA was updated and the old file is gone. */
export const LOAD_FAILED_COPY = {
  eyebrow: 'Could not load',
  title: 'This page could not load.',
  body: 'KNOQRA may have been updated since this tab opened. Reload the page to try again.',
  bodyOnCall:
    'KNOQRA may have been updated since this tab opened. Reload the page after your call.',
  reload: 'Reload',
} as const;

interface ScreenCopy {
  eyebrow: string;
  title: string;
  body: string;
}

/** The same pill as `ButtonLink variant="ghost"`, for the router's `Link`. */
const ghostLinkClass =
  'inline-flex h-10 cursor-pointer items-center justify-center gap-[7px] whitespace-nowrap rounded-full border border-[color:var(--pillBorder)] bg-transparent px-4 font-semibold text-[color:var(--text)] text-sm leading-none focus-visible:outline-2 focus-visible:outline-[color:var(--line)] focus-visible:outline-offset-2';

export interface CrashScreenProps {
  /** Shows "Try again" (or `retryLabel`) when set. */
  onRetry?: () => void;
  retryLabel?: string;
  /** The words on the screen. Defaults to CRASH_COPY. */
  copy?: ScreenCopy;
  /** The "Back to your desk" link. Defaults to a plain link to `/`, which works outside the router. */
  home?: ReactNode;
  /**
   * False when rendered inside a page that already has its `<main>` (the Desk shell), so the
   * screen is a labelled section instead of a second main landmark.
   */
  landmark?: boolean;
}

/**
 * Calm, generic copy: the error itself is never shown, it may hold someone's data. Focus moves to
 * the heading on mount, so keyboard and screen reader users land on the message after the swap.
 */
export function CrashScreen({
  onRetry,
  retryLabel = CRASH_COPY.retry,
  copy = CRASH_COPY,
  home,
  landmark = true,
}: CrashScreenProps) {
  const Root = landmark ? 'main' : 'section';
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    title.current?.focus();
  }, []);

  return (
    <Root aria-labelledby={titleId} className="flex flex-1 flex-col">
      <Panel className="flex flex-1 flex-col items-start justify-center gap-5 p-6 sm:p-10">
        <p className="font-[family-name:var(--font-mono)] text-[11px] text-[color:var(--muted)] uppercase leading-none tracking-[.04em]">
          {copy.eyebrow}
        </p>
        <div role="alert" className="flex flex-col gap-3">
          <h1
            id={titleId}
            ref={title}
            tabIndex={-1}
            className="font-[family-name:var(--font-display)] text-[clamp(32px,4.4vw,52px)] leading-none tracking-[-0.03em] outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--line)] focus-visible:outline-offset-4"
          >
            {copy.title}
          </h1>
          <p className="max-w-[46ch] text-[15px] text-[color:var(--muted)] leading-relaxed">
            {copy.body}
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          {onRetry ? (
            <Button type="button" variant="primary" onClick={onRetry}>
              {retryLabel}
            </Button>
          ) : null}
          {home ?? (
            <ButtonLink variant="ghost" href="/">
              {CRASH_COPY.home}
            </ButtonLink>
          )}
        </div>
      </Panel>
    </Root>
  );
}

/** Load failures already sent from this page, by message (Chrome and Firefox name the file). */
const reportedLoads = new Set<string>();

/**
 * How long a page that reloaded itself may still be here before it offers the Reload button: a
 * "Leave site?" prompt answered Stay cancels the reload.
 */
export const RELOAD_STALL_MS = 3_000;

/**
 * Whether a reload now loses nothing. Not if a call ran since this page opened: during a call a
 * reload would end it, and the page on screen during a call can fail just as the call ends, when a
 * reload would take the call's outcome prompt with it. Not while a call rings in: the reload would
 * drop this tab's ringing leg, and Plivo's SDK asks before it. Not offline: the reload would swap
 * the Desk for the browser's own error page.
 */
function reloadLosesNothing(): boolean {
  if (hadCallSincePageOpened() || isCallRinging()) return false;
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/**
 * The router's `defaultErrorComponent`: a loader or render error in one route. Reports the error
 * once and retries the route in place. StrictMode runs effects twice in development; the refs
 * survive that, so the report and the reload below each happen once.
 *
 * A page whose code could not load (a deploy replaced the file, or the connection dropped) cannot
 * recover in place. The router reloads the page once for it in most cases, but not for Safari's
 * wording when the host answers a missing file with the Desk's page (lib/load-error), and after a
 * Stay on the "Leave site?" prompt during a call that reload is spent. So this screen reloads the
 * page once by itself in each build (lib/load-error) when that loses nothing (reloadLosesNothing)
 * and the tab can record it. Otherwise it offers a Reload button and reports the failure once;
 * during this tab's call it asks for a reload after the call instead, and brings the button back
 * once the call is over. A file that still fails after the reload gets the Reload button too, and
 * is reported once. So does a page still here RELOAD_STALL_MS after it reloaded itself, as when
 * the reload was answered Stay, though without a report: nothing new failed.
 */
export function RouteErrorScreen({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const reported = useRef<unknown>(null);
  const reloadedFor = useRef<unknown>(null);
  // Pages under the Desk layout render inside the shell's <main>.
  const routeId: string = useMatch({
    strict: false,
    select: (match): string => match.routeId ?? '',
  });
  const insideShell = routeId.startsWith('/_app/');
  const loadFailed = isLoadError(error);
  const onCall = useCallInProgress();
  // Decided when this error first shows: a call that ends later does not trigger it.
  const reloading = useMemo(
    () => isLoadError(error) && reloadLosesNothing() && mayReloadFor(error),
    [error],
  );
  /** The reload this screen meant to start could not be recorded, or did not happen. */
  const [stillHere, setStillHere] = useState(false);

  useEffect(() => {
    if (reloading) {
      if (markReloadFor(error)) {
        if (reloadedFor.current !== error) {
          reloadedFor.current = error;
          reloadPage();
        }
        // A reload that goes through ends this page, and the timer with it.
        const timer = setTimeout(() => setStillHere(true), RELOAD_STALL_MS);
        return () => clearTimeout(timer);
      }
      // A reload this tab cannot record would run again on every load: the page offers the
      // button instead, and reports the failure as when it does not reload.
      setStillHere(true);
    }
    if (reported.current === error) return;
    reported.current = error;
    if (loadFailed) {
      const key = error instanceof Error ? error.message : String(error);
      if (reportedLoads.has(key)) return;
      reportedLoads.add(key);
    }
    reportError(error, { where: 'route' });
  }, [error, reloading, loadFailed]);

  const home = (
    <Link to="/" className={ghostLinkClass}>
      {CRASH_COPY.home}
    </Link>
  );

  // The outline stays up while the page reloads.
  if (reloading && !stillHere) return <RoutePending />;

  if (loadFailed) {
    const copy = {
      ...LOAD_FAILED_COPY,
      body: onCall ? LOAD_FAILED_COPY.bodyOnCall : LOAD_FAILED_COPY.body,
    };
    return (
      <CrashScreen
        copy={copy}
        {...(onCall ? {} : { onRetry: reloadPage, retryLabel: LOAD_FAILED_COPY.reload })}
        landmark={!insideShell}
        home={home}
      />
    );
  }

  const retry = () => {
    reset();
    // A failed reload must not become an unhandled rejection; it is reported like the original.
    router.invalidate().catch((failure: unknown) => reportError(failure, { where: 'route' }));
  };

  return <CrashScreen onRetry={retry} landmark={!insideShell} home={home} />;
}
