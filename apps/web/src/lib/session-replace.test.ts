import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REPLACE_LIMIT_MS } from './session-replace';

/** Settles every deferred a test made, so a test that failed early leaves no call holding a lock. */
const unsettled: (() => void)[] = [];

/** A promise and the functions that settle it. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  unsettled.push(() => reject(new Error('the test ended')));
  return { promise, resolve, reject };
}

/** A few turns of the event loop: long enough for a lock that is free to be granted. */
async function ticks(count = 5): Promise<void> {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Web Locks for one lock name, granted as the spec does: in request order, shared with shared,
 * exclusive alone, a lock released when its callback's promise settles, and a request still
 * waiting dropped when its signal aborts.
 */
class SpecLocks {
  private held: LockMode[] = [];
  private queue: { mode: LockMode; grant: () => void }[] = [];

  request<T>(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    const mode = options.mode ?? 'exclusive';
    return new Promise<Awaited<T>>((resolve, reject) => {
      const grant = () => {
        this.held.push(mode);
        const release = () => {
          this.held.splice(this.held.indexOf(mode), 1);
          this.grantWhatCan();
        };
        Promise.resolve()
          .then(() => callback({ name, mode } as Lock))
          .then(
            (value) => {
              release();
              resolve(value as Awaited<T>);
            },
            (error: unknown) => {
              release();
              reject(error);
            },
          );
      };
      const entry = { mode, grant };
      const { signal } = options;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener('abort', () => {
        const at = this.queue.indexOf(entry);
        if (at === -1) return; // already granted: an abort no longer applies
        this.queue.splice(at, 1);
        reject(signal.reason);
        this.grantWhatCan();
      });
      this.queue.push(entry);
      this.grantWhatCan();
    });
  }

  private grantWhatCan(): void {
    for (let next = this.queue[0]; next; next = this.queue[0]) {
      const free =
        next.mode === 'shared' ? this.held.every((m) => m === 'shared') : this.held.length === 0;
      if (!free) return;
      this.queue.shift();
      next.grant();
    }
  }
}

type SessionReplace = typeof import('./session-replace');

/** A tab of the Desk: its own copy of the module, sharing the browser's (stubbed) navigator. */
async function openTab(): Promise<SessionReplace> {
  vi.resetModules();
  return import('./session-replace');
}

afterEach(async () => {
  // Node's own Web Locks are shared by every test in the file: a lock a failed test left held
  // would hold up the tests after it.
  for (const settle of unsettled.splice(0)) settle();
  await ticks();
  vi.unstubAllGlobals();
});

const nodeLocks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;

const lockManagers: [string, () => unknown][] = [
  ['a lock manager that grants as the spec does', () => new SpecLocks()],
  ...(nodeLocks ? [["Node's own Web Locks", () => nodeLocks] as [string, () => unknown]] : []),
];

describe.each(lockManagers)('with Web Locks (%s)', (_name, makeLocks) => {
  const twoTabs = async () => {
    vi.stubGlobal('navigator', { locks: makeLocks() });
    return { a: await openTab(), b: await openTab() };
  };

  it('passes the call result through', async () => {
    const { a } = await twoTabs();
    await expect(a.replacingSession(() => Promise.resolve('ok'))).resolves.toBe('ok');
    await expect(a.replacingSession(() => Promise.reject(new Error('no')))).rejects.toThrow('no');
    await expect(a.checkingSession(() => Promise.resolve(true))).resolves.toBe(true);
  });

  it("holds another tab's session check until the call settles, even when it fails", async () => {
    const { a, b } = await twoTabs();
    const call = deferred<string>();
    let started = false;
    const result = a.replacingSession(() => {
      started = true;
      return call.promise;
    });
    await vi.waitFor(() => expect(started).toBe(true));

    // Tab B's poll got a 401 while the cookie was being replaced.
    let checked = false;
    const check = b.checkingSession(async () => {
      checked = true;
      return 'authenticated';
    });
    await ticks();
    expect(checked).toBe(false);

    call.reject(new Error('wrong code'));
    await expect(result).rejects.toThrow('wrong code');
    await expect(check).resolves.toBe('authenticated');
  });

  it('starts the call only once a check already on its way in another tab is answered', async () => {
    const { a, b } = await twoTabs();
    const answer = deferred<boolean>();
    let asked = false;
    const check = b.checkingSession(() => {
      asked = true;
      return answer.promise;
    });
    await vi.waitFor(() => expect(asked).toBe(true));

    let started = false;
    const result = a.replacingSession(async () => {
      started = true;
      return 'replaced';
    });
    await ticks();
    expect(started).toBe(false);

    answer.resolve(true);
    await expect(check).resolves.toBe(true);
    await expect(result).resolves.toBe('replaced');
  });

  it('lets session checks run side by side', async () => {
    const { a, b } = await twoTabs();
    const slow = deferred<boolean>();
    const first = a.checkingSession(() => slow.promise);
    await expect(b.checkingSession(async () => false)).resolves.toBe(false);
    slow.resolve(true);
    await expect(first).resolves.toBe(true);
  });

  it('runs one call at a time across tabs', async () => {
    const { a, b } = await twoTabs();
    const first = deferred<void>();
    let firstStarted = false;
    const one = a.replacingSession(() => {
      firstStarted = true;
      return first.promise;
    });
    await vi.waitFor(() => expect(firstStarted).toBe(true));
    let secondStarted = false;
    const two = b.replacingSession(async () => {
      secondStarted = true;
    });
    await ticks();
    expect(secondStarted).toBe(false);
    first.resolve();
    await one;
    await two;
    expect(secondStarted).toBe(true);
  });
});

describe.each(lockManagers)("the auth client's fetch (%s)", (_name, makeLocks) => {
  it('sends every GET as a check and every other auth request straight out', async () => {
    vi.stubGlobal('navigator', { locks: makeLocks() });
    const a = await openTab();
    const b = await openTab();
    const call = deferred<void>();
    let started = false;
    const replaced = a.replacingSession(() => {
      started = true;
      return call.promise;
    });
    await vi.waitFor(() => expect(started).toBe(true));

    const sent: string[] = [];
    const fetchInB = b.checkedSessionFetch(async (input) => {
      sent.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response('null');
    });
    const reads = Promise.all([
      fetchInB('https://desk.example/api/auth/get-session'),
      fetchInB(new URL('https://desk.example/api/auth/get-session?disableCookieCache=true')),
      fetchInB(new Request('https://desk.example/api/auth/list-sessions')),
      // Settings refetches the passkey list when the window regains focus.
      fetchInB('https://desk.example/api/auth/passkey/list-user-passkeys', { method: 'GET' }),
      fetchInB('https://desk.example/api/auth/list-accounts', { method: 'get' }),
    ]);
    await fetchInB('https://desk.example/api/auth/two-factor/verify-totp', { method: 'POST' });
    await fetchInB('https://desk.example/api/auth/sign-in/email', { method: 'POST' });
    await fetchInB(
      new Request('https://desk.example/api/auth/passkey/delete-passkey', { method: 'POST' }),
    );
    await ticks();
    expect(sent).toEqual([
      'https://desk.example/api/auth/two-factor/verify-totp',
      'https://desk.example/api/auth/sign-in/email',
      'https://desk.example/api/auth/passkey/delete-passkey',
    ]);

    call.resolve();
    await replaced;
    await reads;
    expect(sent).toHaveLength(8);
  });
});

/** A few real turns of the event loop while setTimeout is faked (lock grants need no timer). */
async function turns(count = 5): Promise<void> {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const never = () => new Promise<never>(() => undefined);

/** Whether a promise has settled yet, and how. */
function watch(promise: Promise<unknown>): { outcome: unknown } {
  const state: { outcome: unknown } = { outcome: 'pending' };
  promise.then(
    (value) => {
      state.outcome = value;
    },
    (error: unknown) => {
      state.outcome = error;
    },
  );
  return state;
}

describe.each(lockManagers)('with Web Locks (%s), when a request stalls', (_name, makeLocks) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(async () => {
    // A stalled call or check never settles: let every hold, wait and limit it may still have run
    // out, so a test that failed before its own advance leaves Node's lock free for the next one.
    await vi.advanceTimersByTimeAsync(REPLACE_LIMIT_MS + 1);
    await turns();
    vi.useRealTimers();
  });

  const twoTabs = async () => {
    vi.stubGlobal('navigator', { locks: makeLocks() });
    return { a: await openTab(), b: await openTab() };
  };

  /** Runs a check in `tab` and reports whether it has started. */
  const watchCheck = (tab: SessionReplace) => {
    const state = { started: false };
    const result = tab.checkingSession(async () => {
      state.started = true;
      return 'checked';
    });
    return { state, result };
  };

  it("lets another tab's check go ahead once a stalled call has kept the lock its limit", async () => {
    const { a, b } = await twoTabs();
    let started = false;
    watch(
      a.replacingSession(() => {
        started = true;
        return never();
      }),
    );
    await turns();
    expect(started).toBe(true);

    const check = watchCheck(b);
    await vi.advanceTimersByTimeAsync(a.LOCK_HOLD_MS - 1);
    await turns();
    expect(check.state.started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await turns();
    expect(check.state.started).toBe(true);
    await expect(check.result).resolves.toBe('checked');
  });

  it('starts a call held up by a stalled check in another tab once the check has had its limit', async () => {
    const { a, b } = await twoTabs();
    let asked = false;
    void b.checkingSession(() => {
      asked = true;
      return never();
    });
    await turns();
    expect(asked).toBe(true);

    // Verify and enable: the button must not stay busy for as long as the stalled check.
    let started = false;
    const result = a.replacingSession(async () => {
      started = true;
      return 'verified';
    });
    await vi.advanceTimersByTimeAsync(a.LOCK_HOLD_MS - 1);
    await turns();
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await turns();
    expect(started).toBe(true);
    await expect(result).resolves.toBe('verified');
  });

  it("tells this tab when its own call has settled, past the lock's hold if need be", async () => {
    const { a, b } = await twoTabs();
    const verify = deferred<string>();
    void a.replacingSession(() => verify.promise);
    await turns();
    let settled = false;
    void a.sessionSettled().then(() => {
      settled = true;
    });
    let otherTab = false;
    void b.sessionSettled().then(() => {
      otherTab = true;
    });
    await vi.advanceTimersByTimeAsync(12_000);
    await turns();
    // Another tab has no call of its own to wait for: it relies on the lock.
    expect(otherTab).toBe(true);
    expect(settled).toBe(false);
    verify.resolve('verified');
    await turns();
    expect(settled).toBe(true);
  });

  it("holds this tab's checks until its own call settles, past the hold, while another tab's go ahead", async () => {
    const { a, b } = await twoTabs();
    const verify = deferred<string>();
    void a.replacingSession(() => verify.promise);
    await turns();
    // A hover in this tab runs a route guard, and another tab's window regains focus.
    const here = watchCheck(a);
    const there = watchCheck(b);
    await vi.advanceTimersByTimeAsync(a.LOCK_HOLD_MS);
    await turns();
    expect(there.state.started).toBe(true);
    expect(here.state.started).toBe(false);
    await vi.advanceTimersByTimeAsync(12_000 - a.LOCK_HOLD_MS);
    await turns();
    expect(here.state.started).toBe(false);
    verify.resolve('verified');
    await turns();
    expect(here.state.started).toBe(true);
    await expect(here.result).resolves.toBe('checked');
  });

  it('stops waiting for a call with no answer at its limit, and says the result is not known yet', async () => {
    const { a } = await twoTabs();
    // The request is not cut off: the server may already have replaced the session.
    const call = watch(a.replacingSession(never));
    await turns();
    let settled = false;
    void a.sessionSettled().then(() => {
      settled = true;
    });
    const check = watchCheck(a);
    await vi.advanceTimersByTimeAsync(a.REPLACE_LIMIT_MS - 1);
    await turns();
    expect(call.outcome).toBe('pending');
    expect(settled).toBe(false);
    expect(check.state.started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await turns();
    expect(call.outcome).toBeInstanceOf(a.ReplaceStillRunning);
    expect(settled).toBe(true);
    expect(check.state.started).toBe(true);
    await expect(check.result).resolves.toBe('checked');
  });

  it('waits for a call that starts while it waits', async () => {
    const { a } = await twoTabs();
    const first = deferred<void>();
    const second = deferred<void>();
    void a.replacingSession(() => first.promise);
    await turns();
    const check = watchCheck(a);
    void a.replacingSession(() => second.promise);
    first.resolve();
    await turns();
    expect(check.state.started).toBe(false);
    // Past the second call's hold on the lock, the check still waits for that call itself.
    await vi.advanceTimersByTimeAsync(a.LOCK_HOLD_MS);
    await turns();
    expect(check.state.started).toBe(false);
    second.resolve();
    await turns();
    expect(check.state.started).toBe(true);
  });

  it('goes ahead without the lock once it has waited its limit', async () => {
    const { a, b } = await twoTabs();
    // Two stalled calls in a row keep the lock for two holds; a check queued behind them stops
    // waiting first and runs without it.
    watch(a.replacingSession(never));
    await turns();
    watch(a.replacingSession(never));
    await turns();
    const check = watchCheck(b);
    await vi.advanceTimersByTimeAsync(b.LOCK_WAIT_MS - 1);
    await turns();
    expect(check.state.started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await turns();
    expect(check.state.started).toBe(true);
    await expect(check.result).resolves.toBe('checked');

    // The second hold runs out too, so the lock is free again (Node's locks outlive the test).
    await vi.advanceTimersByTimeAsync(2 * a.LOCK_HOLD_MS);
    await turns();
    const after = watchCheck(b);
    await turns();
    expect(after.state.started).toBe(true);
  });
});

describe('without Web Locks (an insecure context)', () => {
  const oneTab = async () => {
    vi.stubGlobal('navigator', {});
    return openTab();
  };

  it('passes the call result through', async () => {
    const tab = await oneTab();
    await expect(tab.replacingSession(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it("holds this tab's session checks until the call settles, even when it fails", async () => {
    const tab = await oneTab();
    const call = deferred<string>();
    const result = tab.replacingSession(() => call.promise);
    let checked = false;
    const check = tab.checkingSession(async () => {
      checked = true;
      return true;
    });
    await ticks();
    expect(checked).toBe(false);
    call.reject(new Error('wrong code'));
    await expect(result).rejects.toThrow('wrong code');
    await expect(check).resolves.toBe(true);
  });

  it('holds checks behind a stalled call until its limit, then lets them go while it runs on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const tab = await oneTab();
      const verify = deferred<string>();
      const call = watch(tab.replacingSession(() => verify.promise));
      let checked = false;
      void tab.checkingSession(async () => {
        checked = true;
      });
      // Past the hold that bounds another tab's wait, this tab's checks still wait.
      await vi.advanceTimersByTimeAsync(tab.REPLACE_LIMIT_MS - 1);
      await turns();
      expect(checked).toBe(false);
      expect(call.outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await turns();
      expect(checked).toBe(true);
      expect(call.outcome).toBeInstanceOf(tab.ReplaceStillRunning);

      // The late answer changes nothing here: the next call holds this tab's checks again.
      verify.resolve('verified');
      await turns();
      expect(call.outcome).toBeInstanceOf(tab.ReplaceStillRunning);
      const next = deferred<void>();
      void tab.replacingSession(() => next.promise);
      let checkedAfter = false;
      void tab.checkingSession(async () => {
        checkedAfter = true;
      });
      await turns();
      expect(checkedAfter).toBe(false);
      next.resolve();
      await turns();
      expect(checkedAfter).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for every call that is still running', async () => {
    const tab = await oneTab();
    const first = deferred<void>();
    const second = deferred<void>();
    void tab.replacingSession(() => first.promise);
    void tab.replacingSession(() => second.promise);
    let checked = false;
    void tab.checkingSession(async () => {
      checked = true;
    });
    second.resolve();
    await ticks();
    expect(checked).toBe(false);
    first.resolve();
    await ticks();
    expect(checked).toBe(true);
  });
});
