// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LineStatus } from './call-session';

const session = vi.hoisted(() => ({ line: { status: 'ready' } as LineStatus | null }));
vi.mock('./call-session', () => ({ useCallSession: () => session }));

import { NotificationPrompt } from './notification-prompt';

const store = new Map<string, string>();
let permission: NotificationPermission;
const requestPermission = vi.fn();

beforeEach(() => {
  session.line = { status: 'ready' };
  store.clear();
  permission = 'default';
  requestPermission.mockReset().mockImplementation(async () => {
    permission = 'granted';
    return 'granted';
  });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  });
  vi.stubGlobal(
    'Notification',
    class {
      static get permission() {
        return permission;
      }
      static requestPermission = requestPermission;
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the call notification prompt card', () => {
  it('shows on load without asking the browser: permission needs a click', () => {
    render(<NotificationPrompt />);
    expect(screen.getByText('Never miss a call')).toBeTruthy();
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it('asks the browser only when Allow is clicked, then goes away for good', async () => {
    render(<NotificationPrompt />);
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    expect(requestPermission).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText('Never miss a call')).toBeNull());
    expect(store.get('knoqra.callNotificationsPrompt')).toBe('done');
    expect(store.get('knoqra.callNotifications')).toBe('on');
  });

  it('Not now hides it without asking the browser, and it stays away', () => {
    const { unmount } = render(<NotificationPrompt />);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(requestPermission).not.toHaveBeenCalled();
    expect(screen.queryByText('Never miss a call')).toBeNull();
    unmount();
    render(<NotificationPrompt />);
    expect(screen.queryByText('Never miss a call')).toBeNull();
  });

  it('is not shown once the browser has answered', () => {
    permission = 'denied';
    render(<NotificationPrompt />);
    expect(screen.queryByText('Never miss a call')).toBeNull();
  });

  it('is not shown in a workspace with no phone line: nothing can ring there', () => {
    session.line = null;
    render(<NotificationPrompt />);
    expect(screen.queryByText('Never miss a call')).toBeNull();
  });

  it('is shown while the line is still coming up or offline: a call can ring once it is up', () => {
    session.line = { status: 'connecting' };
    render(<NotificationPrompt />);
    expect(screen.getByText('Never miss a call')).toBeTruthy();
  });
});
