import { Button } from '@knoqra/ui';
import { useRouterState } from '@tanstack/react-router';
import { PhoneIncoming, PhoneOff, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useTitleAlert } from '../../lib/call-alerts';
import { callerLabel } from '../../lib/contacts';
import { iconPill } from '../../lib/ui-classes';
import { type IncomingRing, sessionErrorCopy, useCallSession } from './call-session';
import { LineBanner } from './line-banner';

const CALLS_PATH = '/calls';

/**
 * What the phone line has to say on every desk page, stacked at the top: the line is offline, a
 * second call is waiting, or something about a call failed.
 */
export function CallNotices() {
  const { waiting } = useCallSession();
  return (
    <div className="fixed top-3 left-1/2 z-40 flex w-[min(560px,calc(100vw-24px))] -translate-x-1/2 flex-col gap-2">
      <LineBanner />
      {/* Keyed by caller, so one call's failed decline is not shown on the next. */}
      {waiting ? <CallWaiting key={waiting.fromE164} ring={waiting} /> : null}
      <CallError />
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="flex items-center gap-3 rounded-[20px] border border-[color:var(--panelBorder)] bg-[color:var(--shell)] px-4 py-3 text-[color:var(--text)] [box-shadow:var(--panelShadow)]"
    >
      {children}
    </div>
  );
}

/**
 * Someone calls while a call is live here: who, and Decline. No Answer, since one call runs at a
 * time; if it still rings when the live call ends, the incoming call dialog opens. It takes no
 * focus and makes no sound, so the conversation goes on.
 */
function CallWaiting({ ring }: { ring: IncomingRing }) {
  const { declineWaiting } = useCallSession();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useTitleAlert(true);
  const number = callerLabel(ring.fromE164);
  const name = ring.contact?.displayName ?? ring.callerName;
  return (
    <Notice>
      <PhoneIncoming size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="truncate font-semibold text-[14px] leading-tight">
          {name ? `${name} · ${number}` : number}
        </p>
        <p
          className={`text-[12.5px] leading-tight ${failed ? 'text-[color:var(--danger-text)]' : 'text-[color:var(--muted)]'}`}
        >
          {failed
            ? "We couldn't decline this call. Try again."
            : 'Calling you now. End your call to answer.'}
        </p>
      </div>
      <Button
        variant="danger"
        aria-busy={busy}
        onClick={async () => {
          if (busy) return;
          setBusy(true);
          setFailed((await declineWaiting()) !== null);
          setBusy(false);
        }}
      >
        <PhoneOff size={15} strokeWidth={1.75} aria-hidden="true" />
        Decline
      </Button>
    </Notice>
  );
}

/**
 * A call error, wherever the person is. The Calls page shows it beside the dialer, and the
 * incoming call dialog shows its own.
 */
function CallError() {
  const { error, clearError, incoming } = useCallSession();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  if (!error || pathname === CALLS_PATH || incoming) return null;
  return (
    <Notice>
      <p className="flex-1 text-[13px] text-[color:var(--danger-text)] leading-snug">
        {sessionErrorCopy(error)}
      </p>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={clearError}
        className={`${iconPill} size-8 shrink-0`}
      >
        <X size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </Notice>
  );
}
