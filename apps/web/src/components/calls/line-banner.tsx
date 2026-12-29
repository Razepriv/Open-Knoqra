import { Button } from '@knoqra/ui';
import { CircleAlert } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useCallSession } from './call-session';

/** The red stripe of the design's blocked state, mixed from the bad dot token. */
const stripe: CSSProperties = {
  background:
    'repeating-linear-gradient(135deg, color-mix(in srgb, var(--dot-bad) 22%, var(--shell)) 0 8px, color-mix(in srgb, var(--dot-bad) 10%, var(--shell)) 8px 16px)',
  border: '1px solid color-mix(in srgb, var(--dot-bad) 55%, transparent)',
};

export const LINE_OFFLINE_SIGN_IN_COPY = 'Your line is offline. Sign in again to take calls.';
export const LINE_OFFLINE_RETRY_COPY = 'Your line is offline. Trying to reconnect.';
export const LINE_OFFLINE_REFUSED_COPY = "Your line is offline, so calls won't ring here.";

/**
 * Shown on every desk page while this browser's phone line cannot come up, so a dead line is never
 * silent: calls would not ring here. Only a signed-out session (a 401) asks to sign in again, and
 * the Sign in button keeps the person's place. A refusal for another reason (a paused seat, say)
 * shows the server's own words and Try now, never Sign in. A network or server failure keeps
 * retrying by itself and offers Try now.
 */
export function LineBanner() {
  const { line, retryLine, signIn } = useCallSession();
  if (line?.status !== 'offline') return null;
  const signedOut = line.reason === 'signed_out';
  const copy = signedOut
    ? LINE_OFFLINE_SIGN_IN_COPY
    : line.reason === 'refused'
      ? `${LINE_OFFLINE_REFUSED_COPY}${line.message ? ` ${line.message}` : ''}`
      : LINE_OFFLINE_RETRY_COPY;
  return (
    <div
      role="alert"
      style={stripe}
      className="flex items-center gap-3 rounded-[20px] px-4 py-3 text-[color:var(--text)] [box-shadow:var(--panelShadow)]"
    >
      <CircleAlert size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
      <p className="flex-1 text-[13px] leading-[1.4]">{copy}</p>
      {signedOut ? (
        <Button variant="primary" onClick={signIn}>
          Sign in
        </Button>
      ) : (
        <Button variant="ghost" onClick={retryLine}>
          Try now
        </Button>
      )}
    </div>
  );
}
