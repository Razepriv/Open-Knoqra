import { Button, Panel } from '@knoqra/ui';
import { Link } from '@tanstack/react-router';
import { Phone, SkipForward, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { refusalMessage, useCall } from '../../lib/calls';
import { formatPhone } from '../../lib/contacts';
import { isLiveState } from '../../lib/dial';
import {
  type DialSession,
  type DialSessionItem,
  isOpenSession,
  progressLine,
  type QueueItem,
  useCallQueue,
  useCancelDialSession,
  useCompleteDialItem,
  useCreateDialSession,
  useDialSessions,
  useNextDialItem,
  useStartDialSession,
} from '../../lib/dial-sessions';
import { sessionErrorCopy, useCallSession } from '../calls/call-session';
import { DialStateBanner } from '../calls/dial-state-banner';
import { useDialCheck } from '../calls/use-dial-check';
import { FormAlert } from '../form-alert';

const eyebrow =
  'font-[family-name:var(--font-mono)] font-medium text-[11px] text-[color:var(--muted)] uppercase leading-[1.3] tracking-[.04em]';

const PRIORITY_LABEL: Record<QueueItem['priority'], string> = {
  now: 'Now',
  today: 'Today',
  later: 'Later',
};

/** The page: who to call next, and the call lists (agent-prepared or from the queue) to run. */
export function PowerDialer() {
  const sessions = useDialSessions();
  const [openId, setOpenId] = useState<string | null>(null);
  const open = sessions.data?.items.find((s) => s.id === openId) ?? null;
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(320px,440px)]">
      {open && isOpenSession(open) ? (
        <Runner key={open.id} session={open} onLeave={() => setOpenId(null)} />
      ) : (
        <QueuePanel onStarted={setOpenId} />
      )}
      <Lists
        sessions={sessions.data?.items ?? []}
        loading={sessions.isPending}
        error={sessions.isError}
        openId={openId}
        onOpen={setOpenId}
      />
    </div>
  );
}

function QueuePanel({ onStarted }: { onStarted: (id: string) => void }) {
  const queue = useCallQueue();
  const create = useCreateDialSession();
  const items = queue.data?.items ?? [];
  const left = queue.data?.left;
  const callable = items.filter((i) => i.callableNow);

  async function startList(limit: number) {
    const day = new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    try {
      const session = await create.mutateAsync({ name: `Calls ${day}`, limit });
      onStarted(session.id);
    } catch {
      // The alert below shows the failure.
    }
  }

  return (
    <Panel aria-label="Who to call next" className="flex min-h-0 flex-col gap-4 overflow-auto p-6">
      <div className="flex items-start gap-3">
        <div className="flex flex-col gap-[5px]">
          <span className={eyebrow}>Power dialer</span>
          <h1 className="font-[family-name:var(--font-display)] text-[26px] leading-none tracking-[-0.02em]">
            Who to call next
          </h1>
        </div>
        <span className="flex-1" />
        <Button
          variant="primary"
          disabled={callable.length === 0 || create.isPending}
          aria-busy={create.isPending}
          onClick={() => void startList(Math.min(callable.length, 50))}
        >
          Call the top {Math.min(callable.length, 50) || ''}
        </Button>
      </div>
      <FormAlert
        message={
          create.isError
            ? refusalMessage(create.error, 'Could not start a call list. Try again.')
            : null
        }
      />
      {queue.isError ? (
        <FormAlert message="Could not load who to call next." />
      ) : queue.isPending ? (
        <p className="text-[14px] text-[color:var(--muted)]">Ranking your contacts…</p>
      ) : items.length === 0 ? (
        <p className="text-[14px] text-[color:var(--muted)] leading-relaxed">
          Nobody to call right now. Import a list or ask your AI assistant to add one.
        </p>
      ) : (
        <ol className="flex flex-col gap-2">
          {items.map((item) => (
            <li
              key={item.contactId}
              className="flex items-center gap-3 rounded-[18px] bg-[color:var(--cell)] px-4 py-3 [box-shadow:var(--cellShadow)]"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Link
                  to="/contacts/$contactId"
                  params={{ contactId: item.contactId }}
                  className="truncate font-medium text-[15px] hover:underline"
                >
                  {item.displayName}
                </Link>
                <span className="truncate text-[13px] text-[color:var(--muted)]">
                  {[item.company, formatPhone(item.phoneE164)].filter(Boolean).join(' · ')}
                </span>
                <span className="text-[13px] leading-snug">{item.reasons[0]}</span>
                {item.needsReview ? (
                  <span className="text-[12px] text-[color:var(--muted)]">
                    No call consent recorded. You confirm before dialing.
                  </span>
                ) : null}
                {!item.callableNow ? (
                  <span className="text-[12px] text-[color:var(--muted)]">
                    Outside calling hours there.
                  </span>
                ) : null}
              </div>
              <span className={eyebrow}>{PRIORITY_LABEL[item.priority]}</span>
            </li>
          ))}
        </ol>
      )}
      {left && left.noConsent + left.wrongNumber + left.coolingDown + left.closedHours > 0 ? (
        <p className="text-[13px] text-[color:var(--muted)] leading-relaxed">
          Left out: {left.noConsent} opted out, {left.wrongNumber} wrong numbers, {left.coolingDown}{' '}
          called recently, {left.closedHours} outside calling hours.
        </p>
      ) : null}
    </Panel>
  );
}

function Lists({
  sessions,
  loading,
  error,
  openId,
  onOpen,
}: {
  sessions: DialSession[];
  loading: boolean;
  error: boolean;
  openId: string | null;
  onOpen: (id: string) => void;
}) {
  const openLists = sessions.filter(isOpenSession);
  return (
    <Panel aria-label="Call lists" className="flex min-h-0 flex-col gap-3 overflow-auto p-6">
      <h2 className="font-[family-name:var(--font-display)] text-[20px] leading-none tracking-[-0.02em]">
        Call lists
      </h2>
      {error ? (
        <FormAlert message="Could not load your call lists." />
      ) : loading ? (
        <p className="text-[14px] text-[color:var(--muted)]">Loading…</p>
      ) : openLists.length === 0 ? (
        <p className="text-[14px] text-[color:var(--muted)] leading-relaxed">
          No lists waiting. Lists your AI assistant prepares show up here, ready for you to run.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {openLists.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => onOpen(s.id)}
                aria-pressed={openId === s.id}
                className="flex w-full cursor-pointer flex-col gap-1 rounded-[18px] bg-[color:var(--cell)] px-4 py-3 text-left [box-shadow:var(--cellShadow)]"
              >
                <span className="font-medium text-[15px]">{s.name}</span>
                <span className="text-[13px] text-[color:var(--muted)]">
                  {progressLine(s)} · {s.source === 'agent' ? 'from your AI assistant' : 'from you'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

/**
 * Runs one list: one contact at a time. Calling uses the same line, checks and wallet as the
 * dialer, the person's own confirmation included; this only walks the list and notes how each call
 * went. The call of an item is the one the server recorded on it, never just the last call here.
 */
function Runner({ session, onLeave }: { session: DialSession; onLeave: () => void }) {
  const calls = useCallSession();
  const start = useStartDialSession();
  const next = useNextDialItem();
  const complete = useCompleteDialItem();
  const cancel = useCancelDialSession();
  const [item, setItem] = useState<DialSessionItem | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const inCall = calls.current !== null && isLiveState(calls.current.state);
  const review = useDialCheck({ contactId: item?.contact.id });
  const itemCallId = item?.callId ?? null;
  const itemCall = useCall(itemCallId ?? undefined);
  const itemState = itemCall.data?.state;
  const callEnded =
    itemCallId !== null &&
    !inCall &&
    (itemCall.isError || (itemState !== undefined && !isLiveState(itemState)));
  // Canceled: it never went out, or the person hung up before an answer. They may call again.
  const mayCall = !callEnded || itemState === 'canceled';
  const itemCallLoading = itemCallId !== null && itemCall.isPending;
  const busy = start.isPending || next.isPending || complete.isPending;

  // A new call here (from this button, or its "try again") may be this item's: the server knows, and
  // asking for the next contact again answers with the same item and the call placed for it.
  const nextItem = next.mutateAsync;
  const currentId = calls.current?.id ?? null;
  const asked = useRef<string | null>(null);
  const itemId = item?.id ?? null;
  useEffect(() => {
    if (itemId === null || currentId === null || currentId === itemCallId) return;
    const key = `${itemId}|${currentId}`;
    if (asked.current === key) return;
    asked.current = key;
    nextItem(session.id).then(
      (result) => setItem((now) => (now?.id === result.item?.id ? (result.item ?? now) : now)),
      () => {
        setItem((now) => (now?.id === itemId ? null : now));
        setFailed('Could not check this call. Press Continue to go on with this contact.');
      },
    );
  }, [itemId, itemCallId, currentId, nextItem, session.id]);

  async function load() {
    setFailed(null);
    try {
      if (session.status === 'ready') await start.mutateAsync(session.id);
      const result = await next.mutateAsync(session.id);
      setItem(result.item ?? null);
      if (!result.item) onLeave();
    } catch (error) {
      setFailed(refusalMessage(error, 'Could not get the next contact. Try again.'));
    }
  }

  async function finish(status: 'done' | 'skipped') {
    if (!item) return;
    setFailed(null);
    try {
      await complete.mutateAsync({
        id: session.id,
        itemId: item.id,
        status,
        ...(status === 'done' && itemCallId !== null ? { callId: itemCallId } : {}),
      });
      if (itemCallId !== null && currentId === itemCallId) calls.dismiss();
      calls.clearError();
      setItem(null);
      await load();
    } catch {
      setFailed('Could not save that. Try again.');
    }
  }

  return (
    <Panel aria-label={session.name} className="flex min-h-0 flex-col gap-4 overflow-auto p-6">
      <div className="flex items-start gap-3">
        <div className="flex flex-col gap-[5px]">
          <span className={eyebrow}>{progressLine(session)}</span>
          <h1 className="font-[family-name:var(--font-display)] text-[26px] leading-none tracking-[-0.02em]">
            {session.name}
          </h1>
        </div>
        <span className="flex-1" />
        <Button variant="ghost" onClick={onLeave} disabled={inCall}>
          Back
        </Button>
      </div>

      {item === null ? (
        <div className="flex flex-col gap-3">
          <p className="text-[14px] text-[color:var(--muted)] leading-relaxed">
            {session.counts.pending + session.counts.calling} left in this list. Nothing is dialed
            until you press Call.
          </p>
          <FormAlert message={failed} />
          <Button
            variant="primary"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void load()}
            className="h-12 text-[15px]"
          >
            {session.status === 'ready' ? 'Start' : 'Continue'}
          </Button>
          <Button
            variant="ghost"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate(session.id, { onSuccess: onLeave })}
          >
            <X size={16} aria-hidden="true" /> Cancel this list
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1 rounded-[22px] bg-[color:var(--cell)] px-5 py-4 [box-shadow:var(--cellShadow)]">
            <Link
              to="/contacts/$contactId"
              params={{ contactId: item.contact.id }}
              className="font-[family-name:var(--font-display)] text-[24px] leading-tight hover:underline"
            >
              {item.contact.displayName}
            </Link>
            <span className="text-[14px] text-[color:var(--muted)]">
              {[item.contact.company, formatPhone(item.contact.phoneE164)]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          {calls.error ? <FormAlert message={sessionErrorCopy(calls.error)} /> : null}
          <FormAlert message={failed} />
          {callEnded ? (
            <div className="flex flex-col gap-3">
              <p className="text-[14px] leading-relaxed">
                {mayCall
                  ? 'The call ended before anyone answered. Log how it went and move on, or call again.'
                  : 'The call ended. Log how it went, then move on.'}
              </p>
              <Button variant="ghost" onClick={() => itemCallId && calls.openOutcome(itemCallId)}>
                Log the outcome
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void finish('done')}
                className="h-12 text-[15px]"
              >
                Next contact
              </Button>
            </div>
          ) : null}
          {mayCall ? (
            <div className="flex flex-col gap-3">
              <Button
                variant={callEnded ? 'ghost' : 'primary'}
                disabled={!review.allowed || inCall || calls.dialing || busy || itemCallLoading}
                aria-busy={calls.dialing}
                onClick={() =>
                  void calls.dial({
                    contactId: item.contact.id,
                    ...review.review,
                    dialItemId: item.id,
                  })
                }
                className="h-12 text-[15px]"
              >
                <Phone size={18} aria-hidden="true" /> Call {item.contact.displayName}
              </Button>
              {inCall ? null : <DialStateBanner {...review.banner} />}
              <Button
                variant="ghost"
                disabled={inCall || calls.dialing || busy}
                onClick={() => void finish('skipped')}
              >
                <SkipForward size={16} aria-hidden="true" /> Skip
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </Panel>
  );
}
