import { Button } from '@knoqra/ui';
import { Bell } from 'lucide-react';
import {
  dismissNotificationPrompt,
  enableCallNotifications,
  useNotificationPrompt,
} from '../../lib/call-alerts';
import { useCallSession } from './call-session';

/**
 * A one-time card after sign-in that asks to allow call notifications. Browsers only show their
 * permission prompt after a click, so Allow is that click: nothing asks on page load. Not now (or
 * either answer) keeps the card from coming back; Settings has the same switch. Only shown where
 * a call can ring in this browser: the workspace has a live phone line.
 */
export function NotificationPrompt() {
  const canAsk = useNotificationPrompt();
  const { line } = useCallSession();
  if (!canAsk || line === null) return null;
  return (
    <section
      aria-label="Call notifications"
      className="fixed right-3 bottom-24 z-30 flex w-[min(340px,calc(100vw-24px))] flex-col gap-3 rounded-[20px] border border-[color:var(--panelBorder)] bg-[color:var(--shell)] p-4 text-[color:var(--text)] [box-shadow:var(--panelShadow)] lg:right-6 lg:bottom-6"
    >
      <div className="flex items-start gap-3">
        <Bell size={18} strokeWidth={1.75} aria-hidden="true" className="mt-px shrink-0" />
        <div className="flex flex-col gap-1">
          <p className="font-semibold text-[14px] leading-[1.3]">Never miss a call</p>
          <p className="text-[13px] text-[color:var(--muted)] leading-[1.45]">
            Get a pop-up when a call rings, even if KNOQRA is in another tab. Keep the Desk open.
          </p>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={dismissNotificationPrompt}>
          Not now
        </Button>
        <Button
          variant="primary"
          onClick={() => {
            void enableCallNotifications().finally(dismissNotificationPrompt);
          }}
        >
          Allow
        </Button>
      </div>
    </section>
  );
}
