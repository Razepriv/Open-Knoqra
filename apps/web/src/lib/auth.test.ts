// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The auth client sends its GET requests through the session lock (lib/session-replace), so a
 * read never carries a cookie that two-factor is replacing in another tab. This records the lock
 * requests a real client makes.
 */

const lockModes: LockMode[] = [];
const sent: string[] = [];
/** Whether the server holds the new session yet: get-session answers with it from then on. */
let replaced = false;

beforeEach(() => {
  lockModes.length = 0;
  sent.length = 0;
  replaced = false;
  vi.resetModules();
  vi.stubGlobal('navigator', {
    ...navigator,
    locks: {
      request: (_name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) => {
        lockModes.push(options.mode ?? 'exclusive');
        return Promise.resolve().then(() => callback(null));
      },
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      sent.push(path);
      const session = { session: { id: 'session_2' }, user: { id: 'user_1' } };
      const body = replaced && path === '/api/auth/get-session' ? session : null;
      return new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('authClient', () => {
  it('reads the session and the device list under the shared session lock', async () => {
    const { authClient } = await import('./auth');
    await authClient.getSession();
    await authClient.listSessions();
    expect(sent).toEqual(['/api/auth/get-session', '/api/auth/list-sessions']);
    expect(lockModes).toEqual(['shared', 'shared']);
  });

  it('reads the passkey list under the shared session lock', async () => {
    const { listPasskeys } = await import('./passkeys');
    await listPasskeys().catch(() => undefined);
    expect(sent).toEqual(['/api/auth/passkey/list-user-passkeys']);
    expect(lockModes).toEqual(['shared']);
  });

  it('sends other auth requests without the lock', async () => {
    const { authClient } = await import('./auth');
    const { removePasskey } = await import('./passkeys');
    await authClient.signIn.email({ email: 'ana@example.com', password: 'not-a-real-one' });
    await removePasskey('passkey_1').catch(() => undefined);
    expect(sent).toEqual(['/api/auth/sign-in/email', '/api/auth/passkey/delete-passkey']);
    expect(lockModes).toEqual([]);
  });
});

describe('createAppUnauthorizedHandler', () => {
  // The handler main.tsx binds to the query and mutation caches.
  async function appHandler() {
    const { createAppUnauthorizedHandler } = await import('./auth');
    const navigate = vi.fn();
    const clear = vi.fn();
    const invalidateQueries = vi.fn();
    const onUnauthorized = createAppUnauthorizedHandler(
      { navigate, state: { location: { pathname: '/settings', searchStr: '' } } },
      { clear, invalidateQueries },
    );
    return { onUnauthorized, navigate, clear, invalidateQueries };
  }

  it('signs out once the server says the session ended', async () => {
    const { ApiError } = await import('./api');
    const { onUnauthorized, navigate, clear, invalidateQueries } = await appHandler();
    onUnauthorized(new ApiError(401, 'Unauthorized'));
    await vi.waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({
        to: '/sign-in',
        search: { next: '/settings', expired: true },
      }),
    );
    expect(clear).toHaveBeenCalled();
    expect(invalidateQueries).not.toHaveBeenCalled();
    expect(sent).toEqual(['/api/auth/get-session']);
  });

  it('keeps the user signed in after a 401 during a slow two-factor verify in this tab', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { replacingSession } = await import('./session-replace');
      const { ApiError } = await import('./api');
      const { onUnauthorized, navigate, invalidateQueries } = await appHandler();
      // Verify runs 12 s, past the session lock's hold, then the server holds the new session.
      const verified = replacingSession(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              replaced = true;
              resolve('verified');
            }, 12_000);
          }),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      // A poll sent with the old cookie comes back 401.
      onUnauthorized(new ApiError(401, 'Unauthorized'));
      await vi.advanceTimersByTimeAsync(11_000);
      await expect(verified).resolves.toBe('verified');
      await vi.waitFor(() => expect(invalidateQueries).toHaveBeenCalled());
      expect(navigate).not.toHaveBeenCalled();
      expect(sent).toEqual(['/api/auth/get-session']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('currentSession', () => {
  // Every route guard reads the session this way (_app, sign-in, sign-up, two-factor).
  it("waits for a slow two-factor verify in this tab, so a guard doesn't sign the user out", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { currentSession } = await import('./auth');
      const { replacingSession } = await import('./session-replace');
      // Verify runs 12 s, past the session lock's hold, then the server holds the new session.
      const verified = replacingSession(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              replaced = true;
              resolve('verified');
            }, 12_000);
          }),
      );
      await vi.advanceTimersByTimeAsync(9_000);
      // A hover over a link (preload on intent) runs a guard while verify is still running.
      const read = currentSession();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(verified).resolves.toBe('verified');
      await expect(read).resolves.toEqual({
        status: 'authenticated',
        session: { session: { id: 'session_2' }, user: { id: 'user_1' } },
      });
      expect(sent).toEqual(['/api/auth/get-session']);
    } finally {
      vi.useRealTimers();
    }
  });
});
