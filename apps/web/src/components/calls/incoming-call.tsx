import { Avatar, Button } from '@knoqra/ui';
import { Phone, PhoneOff } from 'lucide-react';
import { useState } from 'react';
import { useIncomingNotification, useIncomingRingtone, useTitleAlert } from '../../lib/call-alerts';
import { callErrorMessage, useCancelCall } from '../../lib/calls';
import { callerLabel, gradientFor } from '../../lib/contacts';
import { DialogShell } from '../dialog-shell';
import {
  type CallSessionError,
  DECLINED_RECORD_MS,
  type IncomingRing,
  sessionErrorCopy,
  useCallSession,
} from './call-session';

/** The ring that was closed or declined here. */
interface HiddenRing {
  from: string;
  invite: IncomingRing['invite'];
  at: number;
}

/**
 * Still the ring that was closed: the same invite, or the server's record of it arriving after the
 * line went quiet. A new invite is the caller's next call, so it always shows.
 */
function isHiddenRing(ring: IncomingRing, hidden: HiddenRing | null): boolean {
  if (!hidden || hidden.from !== ring.fromE164) return false;
  if (ring.invite) return ring.invite === hidden.invite;
  return Date.now() - hidden.at < DECLINED_RECORD_MS;
}

/**
 * Rings on every desk page for a call ringing here: Answer, or Decline. It opens the moment the
 * phone line's own invite arrives, with the caller's number ("No caller ID" when the caller shows
 * none), without waiting for the server's record of the call (see `CallSessionValue.incoming`).
 * Answer then waits for that record and the server's answer before the line is answered; the
 * button says so meanwhile. Closing it only hides it here; the call keeps ringing until it is
 * answered or ends. While it rings the tab title flashes and, while this tab is in the background,
 * a system notification shows (when the browser allows it) and the ringtone plays.
 */
export function IncomingCall() {
  const session = useCallSession();
  const decline = useCancelCall();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [hiddenRing, setHiddenRing] = useState<HiddenRing | null>(null);
  /** Only this dialog's own Answer failure is shown here, never an unrelated session error. */
  const [failed, setFailed] = useState<{ key: string; error: CallSessionError } | null>(null);
  /** Answer was pressed and is still going through (finding the record, the server's answer). */
  const [answering, setAnswering] = useState(false);
  const ring = session.incoming;
  // A ring without a server id yet is told apart by its number; the id takes over when it arrives.
  const key = ring ? (ring.callId ?? `invite:${ring.fromE164}`) : '';
  const shown =
    ring !== null && !(ring.callId && hidden.has(ring.callId)) && !isHiddenRing(ring, hiddenRing);
  const name = ring
    ? (ring.contact?.displayName ?? ring.callerName ?? callerLabel(ring.fromE164))
    : '';
  useTitleAlert(ring !== null);
  useIncomingRingtone(ring !== null);
  // Clicking the system notification brings the tab forward and opens this dialog again.
  useIncomingNotification(ring !== null, name, () => {
    setHidden(new Set());
    setHiddenRing(null);
  });
  if (!ring || !shown) return null;
  const answerError = failed?.key === key ? failed.error : null;
  const hide = () => {
    if (ring.callId) setHidden((ids) => new Set([...ids, key]));
    setHiddenRing({ from: ring.fromE164, invite: ring.invite, at: Date.now() });
  };
  const known = ring.contact !== null || ring.callerName !== null;
  return (
    <DialogShell
      open
      onOpenChange={(open) => {
        if (!open) hide();
      }}
      title="Incoming call"
      size="sm"
      initialFocusId="incoming-answer"
      description={
        known
          ? `${name} · ${callerLabel(ring.fromE164)}`
          : ring.fromE164.trim() === ''
            ? 'The caller is not showing their number.'
            : 'A number not in your contacts.'
      }
    >
      <div className="flex flex-col items-center gap-4">
        <Avatar
          name={name}
          gradient={gradientFor(ring.contact?.id ?? ring.fromE164)}
          size={72}
          className="[box-shadow:var(--shadow-avatar)]"
        />
        <p className="font-[family-name:var(--font-display)] text-[22px] leading-none">{name}</p>
        {decline.isError || answerError ? (
          <p role="alert" className="text-center text-[13px] text-[color:var(--danger-text)]">
            {decline.isError ? callErrorMessage(decline.error) : null}
            {!decline.isError && answerError ? sessionErrorCopy(answerError) : null}
          </p>
        ) : null}
        <div className="flex gap-2">
          <Button
            variant="danger"
            onClick={() => {
              // Silence the line's own ring at once; the server's cancel follows when it has a record.
              session.declineInvite();
              if (ring.callId) decline.mutate(ring.callId, { onSuccess: hide });
              else hide();
            }}
            aria-busy={decline.isPending}
          >
            <PhoneOff size={15} strokeWidth={1.75} aria-hidden="true" />
            Decline
          </Button>
          <Button
            id="incoming-answer"
            variant="primary"
            disabled={answering}
            aria-busy={answering}
            onClick={async () => {
              setFailed(null);
              setAnswering(true);
              try {
                const error = await session.answer(ring.callId);
                if (error) setFailed({ key, error });
              } finally {
                setAnswering(false);
              }
            }}
          >
            <Phone size={15} strokeWidth={1.75} aria-hidden="true" />
            {answering ? 'Connecting…' : 'Answer'}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
