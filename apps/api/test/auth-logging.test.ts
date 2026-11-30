import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_LIBRARY_LOG, writeAuthLog } from '../src/auth/auth-logger';
import { authPost, get, PASSWORD, signUp, uniqueEmail, withAdminDb } from './helpers';

/**
 * Better Auth's database errors carry the query's bound values (emails, names, session tokens,
 * password hashes). Whatever the Worker writes to the console ends up in Workers Logs, so these
 * tests break one table privilege at a time, drive the auth routes, and read every console line.
 */

const SINKS = ['log', 'info', 'warn', 'error', 'debug'] as const;
const INSUFFICIENT_PRIVILEGE = '42501';

/** Every console line written during the current test, flattened to text. */
let lines: string[] = [];

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** An Error prints its message and own properties (Drizzle keeps `query` and `params` there). */
function flatten(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) {
    const cause = value.cause !== undefined && depth < 5 ? flatten(value.cause, depth + 1) : '';
    return `${value.name}: ${value.message} ${json({ ...value })} ${cause}`;
  }
  return json(value);
}

function output(): string {
  return lines.join('\n');
}

/** The structured lines written by lib/logger.ts. */
function entries(): Record<string, unknown>[] {
  return lines.flatMap((line) => {
    try {
      const parsed: unknown = JSON.parse(line);
      return parsed && typeof parsed === 'object' ? [parsed as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

/** True when `error` or one of its causes carries the pg `code`. */
function hasCode(error: unknown, code: string): boolean {
  for (let e = error, depth = 0; e && typeof e === 'object' && depth < 6; depth++) {
    const record = e as { code?: unknown; cause?: unknown };
    if (record.code === code) return true;
    e = record.cause;
  }
  return false;
}

/** True for a logged Drizzle query error: name, query kept, values replaced, pg code kept. */
function isRedactedQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  return (
    typeof name === 'string' &&
    typeof message === 'string' &&
    message.startsWith('Failed query:') &&
    message.endsWith('params: [redacted]') &&
    hasCode(error, INSUFFICIENT_PRIVILEGE)
  );
}

/** The structured lines that log the failed query as a redacted error object. */
function loggedDatabaseErrors(): Record<string, unknown>[] {
  return entries().filter((entry) => isRedactedQueryError(entry.error));
}

function expectNoBoundValues(...values: string[]): void {
  const text = output();
  for (const value of values) expect(text).not.toContain(value);
  // A Drizzle message may keep its query, but never the values after `params:`.
  expect(text).not.toMatch(/params:(?! \[redacted\])/);
}

/** Takes one privilege away from the app role while `fn` runs. Table names are constants here. */
async function withoutPrivilege(
  privilege: 'select' | 'insert',
  table: string,
  fn: () => Promise<void>,
): Promise<void> {
  await withAdminDb((db) =>
    db.execute(sql.raw(`revoke ${privilege} on "${table}" from knoqra_app`)),
  );
  try {
    await fn();
  } finally {
    await withAdminDb((db) =>
      db.execute(sql.raw(`grant ${privilege} on "${table}" to knoqra_app`)),
    );
  }
}

function sessionToken(cookie: string): string {
  const pair = cookie.split('; ').find((c) => c.startsWith('better-auth.session_token='));
  if (!pair) throw new Error('no session cookie');
  return decodeURIComponent(pair.slice(pair.indexOf('=') + 1)).split('.')[0] as string;
}

function signUpBody(email: string, name: string) {
  return { email, password: PASSWORD, name, acceptTerms: true };
}

beforeEach(() => {
  lines = [];
  for (const sink of SINKS) {
    vi.spyOn(console, sink).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => flatten(arg)).join(' '));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Shaped like drizzle-orm's query error: values in the message and in `params`. */
function queryError(email: string): Error {
  const cause = Object.assign(new Error('permission denied for table user'), {
    code: INSUFFICIENT_PRIVILEGE,
  });
  return Object.assign(
    new Error(`Failed query: select "id" from "user" where "email" = $1\nparams: ${email}`, {
      cause,
    }),
    { query: 'select "id" from "user" where "email" = $1', params: [email] },
  );
}

describe('writeAuthLog', () => {
  const email = 'someone@example.test';

  it('keeps the text and the redacted error, and drops other arguments', () => {
    writeAuthLog(
      'error',
      'Failed to create user',
      { where: [{ value: email }] },
      queryError(email),
    );
    expectNoBoundValues(email);
    expect(entries()).toEqual([
      expect.objectContaining({
        level: 'error',
        msg: AUTH_LIBRARY_LOG,
        message: 'Failed to create user',
      }),
    ]);
    expect(isRedactedQueryError(entries()[0]?.error)).toBe(true);
  });

  it('redacts an error passed as the message itself', () => {
    writeAuthLog('error', queryError(email));
    expectNoBoundValues(email);
    const [entry] = entries();
    expect(entry?.message).toBeUndefined();
    expect(isRedactedQueryError(entry?.error)).toBe(true);
  });

  it('redacts query values written into the text', () => {
    writeAuthLog('warn', `Failed query: select 1\nparams: ${email}`);
    expectNoBoundValues(email);
    expect(entries()).toEqual([
      expect.objectContaining({
        level: 'warn',
        message: 'Failed query: select 1\nparams: [redacted]',
      }),
    ]);
  });
});

describe('auth logging when the database fails', () => {
  it('keeps the email out of the logs when the sign-in lookup fails', async () => {
    const email = uniqueEmail('log-sign-in');
    await signUp(email, 'Log Sign In');
    lines = [];

    await withoutPrivilege('select', 'user', async () => {
      const r = await authPost('/api/auth/sign-in/email', { email, password: PASSWORD });
      expect(r.status).toBe(500);
      await r.arrayBuffer();
    });

    expectNoBoundValues(email);
    expect(output()).not.toContain('SERVER_ERROR');
    expect(loggedDatabaseErrors().length).toBeGreaterThan(0);
  });

  it('keeps the session token out of the logs when the session read fails', async () => {
    const cookie = await signUp(uniqueEmail('log-session'), 'Log Session');
    const token = sessionToken(cookie);
    lines = [];

    await withoutPrivilege('select', 'session', async () => {
      const r = await get('/api/v1/me', cookie);
      expect(r.status).toBe(500);
      await r.arrayBuffer();
    });

    expectNoBoundValues(token);
    expect(loggedDatabaseErrors().length).toBeGreaterThan(0);
  });

  it('keeps the name and email out of the logs when the user insert fails', async () => {
    const email = uniqueEmail('log-user-insert');
    const name = `Insert Name ${crypto.randomUUID().slice(0, 8)}`;

    await withoutPrivilege('insert', 'user', async () => {
      const r = await authPost('/api/auth/sign-up/email', signUpBody(email, name));
      expect(r.status).toBe(422);
      await r.arrayBuffer();
    });

    expectNoBoundValues(email, name);
    expect(loggedDatabaseErrors().length).toBeGreaterThan(0);
  });

  it('keeps the name out of the logs when the workspace insert fails during sign-up', async () => {
    const email = uniqueEmail('log-workspace');
    const name = `Workspace Name ${crypto.randomUUID().slice(0, 8)}`;

    await withoutPrivilege('insert', 'organization', async () => {
      const r = await authPost('/api/auth/sign-up/email', signUpBody(email, name));
      expect(r.status).toBe(500);
      await r.arrayBuffer();
    });

    expectNoBoundValues(email, name);
    expect(output()).not.toContain('SERVER_ERROR');
    expect(loggedDatabaseErrors().length).toBeGreaterThan(0);
  });

  it('logs a failed consent record as a redacted error and still signs the user up', async () => {
    const email = uniqueEmail('log-terms');

    await withoutPrivilege('insert', 'user_prefs', async () => {
      const r = await authPost('/api/auth/sign-up/email', signUpBody(email, 'Log Terms'));
      expect(r.status).toBe(200);
      await r.arrayBuffer();
    });

    expectNoBoundValues(email);
    const failed = entries().find((entry) => entry.msg === 'auth.terms_record_failed');
    expect(isRedactedQueryError(failed?.error)).toBe(true);
  });

  it('keeps the email out of the logs on a sign-up for an address that already exists', async () => {
    const email = uniqueEmail('log-existing');
    await signUp(email, 'Log Existing');
    lines = [];

    const r = await authPost('/api/auth/sign-up/email', signUpBody(email, 'Log Existing'));
    expect(r.status).toBe(422);
    await r.arrayBuffer();

    expectNoBoundValues(email);
  });
});
