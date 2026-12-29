/**
 * Some auth calls replace the session cookie: verifying the first two-factor code and turning
 * two-factor off each create a new session and delete the old one. A request sent with the old
 * cookie while such a call runs comes back 401, and a session check sent with it is told there is
 * no session, which clears the cookie. Every tab of the browser shares that cookie, so a check from
 * another open tab could delete the new one. So the call and the session checks take one lock: a
 * check waits for a call that is running in any tab, and a call waits for a check that is already
 * on its way. Every Better Auth endpoint that reads the session clears the cookie when it finds the
 * session gone, so the auth client sends each of its GET requests through `checkedSessionFetch`:
 * route guards, the 401 handler's check, `useSession` refetches, the device list and the passkey
 * list all wait this way. Its other requests (sign-in, verify, revoke and the like) are sent by a
 * click and go straight out.
 *
 * Neither side waits or holds the lock for long, so a request that stalls in one tab cannot hold
 * up the others: a call or check waits at most LOCK_WAIT_MS for the lock and then goes ahead
 * without it, and keeps the lock at most LOCK_HOLD_MS, even while its request is still running.
 *
 * In the tab that runs the call, the checks wait longer: until the call has settled
 * (`sessionSettled`), past LOCK_HOLD_MS if it takes that long. A verify that runs past the hold is
 * still about to replace the cookie, and a check sent before it lands (a route guard on a click or
 * a hover, the 401 handler, a refetch on focus) would find no session and sign the user out. So
 * that a request that never returns cannot hold up this tab's navigation for good, this tab stops
 * waiting for a call once it has run REPLACE_LIMIT_MS: the checks go ahead, and the caller hears
 * that the result is not known yet (`ReplaceStillRunning`). The request itself runs on: the server
 * may already have replaced the session, and its new cookie can still land.
 *
 * The lock is a Web Lock, which every tab of this origin shares. A browser without Web Locks (the
 * Desk served over plain http from a LAN address is not a secure context) has only this tab's own
 * calls to wait for.
 */
const LOCK = 'knoqra.session-cookie';

/** The longest a call or check waits for the lock before it goes ahead without it. */
export const LOCK_WAIT_MS = 10_000;
/** The longest one call or check keeps the lock: past this, the others go ahead. */
export const LOCK_HOLD_MS = 8_000;
/**
 * The longest this tab waits for a call, its wait for the lock included. Past this its session
 * checks go ahead, and the caller hears `ReplaceStillRunning`; the request runs on.
 */
export const REPLACE_LIMIT_MS = 30_000;

/**
 * A call that has run REPLACE_LIMIT_MS without an answer. Its request was not cut off, so the
 * change may still have gone through: the caller says the result is not known yet.
 */
export class ReplaceStillRunning extends Error {
  constructor() {
    super('replace_still_running');
    this.name = 'ReplaceStillRunning';
  }
}

/** This tab's calls that have neither settled nor run REPLACE_LIMIT_MS. */
let ownCalls = 0;
/** What waits for `ownCalls` to reach zero. */
let whenSettled: (() => void)[] = [];

const settle = (): undefined => undefined;

function webLocks(): LockManager | null {
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null;
}

/** Settles when `running` settles or once `ms` have passed, whichever comes first. */
function settledWithin(running: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void running.then(settle, settle).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Runs `work` under the lock in `mode`: it waits at most LOCK_WAIT_MS for the lock and then runs
 * without it, and it keeps the lock at most LOCK_HOLD_MS. Settles as `work` does.
 */
function underLock<T>(locks: LockManager, mode: LockMode, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let running: Promise<T> | null = null;
    const start = (): Promise<T> => {
      const started = new Promise<T>((done) => done(work()));
      running = started;
      started.then(resolve, reject);
      return started;
    };
    const waiting = new AbortController();
    const timer = setTimeout(() => waiting.abort(), LOCK_WAIT_MS);
    locks
      .request(LOCK, { mode, signal: waiting.signal }, () => {
        clearTimeout(timer);
        return settledWithin(start(), LOCK_HOLD_MS);
      })
      .catch(() => {
        clearTimeout(timer);
        // The wait ran out, or the browser refused the request: go ahead without the lock.
        if (!running) start();
      });
  });
}

/**
 * Runs an auth call that replaces the session cookie. It starts once no session check is running
 * in any tab, and session checks wait until it has settled, whether it succeeds or fails: another
 * tab's for at most LOCK_HOLD_MS, this tab's for at most REPLACE_LIMIT_MS. Settles as the call
 * does, or rejects with `ReplaceStillRunning` once it has run REPLACE_LIMIT_MS, while its request
 * runs on.
 */
export function replacingSession<T>(call: () => Promise<T>): Promise<T> {
  ownCalls += 1;
  const locks = webLocks();
  const running = locks
    ? underLock(locks, 'exclusive', call)
    : new Promise<T>((done) => done(call()));
  return new Promise<T>((resolve, reject) => {
    let waiting = true;
    const stopWaiting = (): void => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(timer);
      ownCalls -= 1;
      if (ownCalls > 0) return;
      const resumes = whenSettled;
      whenSettled = [];
      for (const resume of resumes) resume();
    };
    const timer = setTimeout(() => {
      stopWaiting();
      reject(new ReplaceStillRunning());
    }, REPLACE_LIMIT_MS);
    running.then(
      (value) => {
        stopWaiting();
        resolve(value);
      },
      (error: unknown) => {
        stopWaiting();
        reject(error);
      },
    );
  });
}

/**
 * Settles once every call in this tab that replaces the session cookie has settled, or has run
 * REPLACE_LIMIT_MS, including a call that starts while it waits. Another tab's calls are left to
 * the lock.
 */
export function sessionSettled(): Promise<void> {
  if (ownCalls === 0) return Promise.resolve();
  return new Promise((resume) => whenSettled.push(resume));
}

/**
 * Runs a session check once no call that replaces the session cookie is running, in this tab or
 * another, and holds such calls until the check is done. Checks do not wait for each other. A
 * check waits for another tab's call at most LOCK_WAIT_MS and holds it at most LOCK_HOLD_MS; it
 * waits for this tab's own call until `sessionSettled`.
 */
export function checkingSession<T>(check: () => Promise<T>): Promise<T> {
  if (ownCalls > 0) return sessionSettled().then(() => checkingSession(check));
  const locks = webLocks();
  if (locks) return underLock(locks, 'shared', check);
  return new Promise<T>((done) => done(check()));
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** The method a fetch sends: `init`'s, else the Request's, else GET. */
function methodOf(input: RequestInfo | URL, init?: RequestInit): string {
  const fromRequest = typeof Request !== 'undefined' && input instanceof Request;
  return (init?.method ?? (fromRequest ? input.method : 'GET')).toUpperCase();
}

/**
 * A fetch for the auth client: each GET runs as a session check, so it waits while two-factor
 * replaces the cookie, in this tab or another, within the limits above. Requests with any other
 * method go straight out. A GET sent from inside a `replacingSession` call would wait for that
 * call to end, so none is.
 */
export function checkedSessionFetch(base: Fetch = (input, init) => fetch(input, init)): Fetch {
  return (input, init) =>
    methodOf(input, init) === 'GET' ? checkingSession(() => base(input, init)) : base(input, init);
}
