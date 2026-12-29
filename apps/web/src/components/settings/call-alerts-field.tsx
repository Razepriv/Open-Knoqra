import { useState } from 'react';
import {
  disableCallNotifications,
  enableCallNotifications,
  useCallNotifications,
} from '../../lib/call-alerts';
import { CheckboxField } from '../checkbox-field';

/**
 * Settings: a desktop notification when a call rings, through the browser's own Notification API
 * (no push service). It is kept per browser, and turning it on asks the browser's permission. It
 * shows while the Desk is open in a background tab, not once the tab is closed.
 */
export function CallAlertsField() {
  const { on, support } = useCallNotifications();
  const [error, setError] = useState<string | null>(null);
  const blocked = support === 'denied';
  const unsupported = support === 'unsupported';
  const hint = unsupported
    ? "This browser can't show desktop notifications."
    : blocked
      ? 'Notifications are blocked for this site. Click the lock icon next to the address, set Notifications to Allow, then reload this page.'
      : 'A pop-up on this computer when a call rings while KNOQRA is in another tab. Keep the Desk open.';
  return (
    <CheckboxField
      id="call-alerts"
      label="Incoming call alerts"
      hint={hint}
      checked={on}
      disabled={unsupported || (blocked && !on)}
      error={error ?? undefined}
      onChange={(event) => {
        setError(null);
        if (!event.target.checked) {
          disableCallNotifications();
          return;
        }
        void enableCallNotifications().then((result) => {
          if (result !== 'granted') {
            setError('The browser did not allow notifications, so call alerts stay off.');
          }
        });
      }}
    />
  );
}
