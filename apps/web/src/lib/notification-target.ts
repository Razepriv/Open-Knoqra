import type { LinkProps } from '@tanstack/react-router';
import { deskSlot } from '../extensions';
import type { AppNotification } from './notifications';

/** The Desk page a notification opens. */
export interface NotificationTarget {
  to: LinkProps['to'];
  params?: Record<string, string>;
  search?: Record<string, string>;
  hash?: string;
}

/**
 * Where a notification leads: the thing it is about, or the page that shows it. The edition names
 * the pages for its own kinds. Null when there is nothing to open.
 */
export function notificationTarget(
  item: Pick<AppNotification, 'refType' | 'refId'>,
): NotificationTarget | null {
  switch (item.refType) {
    case 'task':
      return { to: '/tasks' };
    // The Calls page also has the credit and the spend cap that cut a call off.
    case 'call':
    case 'call_blocked':
      return { to: '/calls' };
    case 'conversation':
      return item.refId ? { to: '/inbox', search: { thread: item.refId } } : null;
    case 'contact':
      return item.refId ? { to: '/contacts/$contactId', params: { contactId: item.refId } } : null;
    default:
      return deskSlot('notificationTarget')?.(item) ?? null;
  }
}
