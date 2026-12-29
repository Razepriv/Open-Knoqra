import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { member, session } from '@knoqra/db';
import { and, eq, ne } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { sentEmails } from '../src/lib/email';
import {
  disconnectUser,
  MEMBERSHIP_ENDED_CODE,
  publish,
  REALTIME_CHECKED_HEADER,
  REALTIME_SESSION_CREATED_HEADER,
  REALTIME_SESSION_EXPIRES_HEADER,
  REALTIME_SESSION_HEADER,
  REALTIME_USER_HEADER,
  type RealtimeMessage,
  SESSION_ENDED_CLOSE,
} from '../src/lib/realtime';
import { isRealtimeOriginAllowed } from '../src/routes/realtime';
import {
  api,
  authPost,
  BASE,
  cookieHeader,
  get,
  PASSWORD,
  signIn,
  signUp,
  signUpTeammate,
  uniqueEmail,
  withAdminDb,
} from './helpers';

type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };

async function orgOf(cookie: string): Promise<string> {
  const body = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
  }>;
  const id = body.data?.organization.id;
  if (!id) throw new Error('no active organization');
  return id;
}

function upgrade(headers: Record<string, string>): Promise<Response> {
  return api('/api/v1/realtime', { headers: { upgrade: 'websocket', ...headers } });
}

/**
 * An accepted client socket, a queue of the text frames it has received, every frame so far, and
 * the close the server sent (if any).
 */
interface Client {
  ws: WebSocket;
  next: () => Promise<string>;
  received: string[];
  closed: Promise<{ code: number; reason: string }>;
}

async function connect(cookie: string): Promise<Client> {
  const r = await upgrade({ cookie, origin: BASE });
  expect(r.status).toBe(101);
  const ws = r.webSocket;
  if (!ws) throw new Error('no webSocket on the 101 response');
  ws.accept();
  const queued: string[] = [];
  const received: string[] = [];
  const waiting: Array<(value: string) => void> = [];
  ws.addEventListener('message', (event) => {
    const text = String(event.data);
    received.push(text);
    const resolve = waiting.shift();
    if (resolve) resolve(text);
    else queued.push(text);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }));
  });
  const next = () => {
    const ready = queued.shift();
    return ready !== undefined
      ? Promise.resolve(ready)
      : new Promise<string>((resolve) => waiting.push(resolve));
  };
  return { ws, next, received, closed };
}

/** The close the server sent, or 'open' when none came within `ms`. */
function closeWithin(
  client: Client,
  ms = 2000,
): Promise<{ code: number; reason: string } | 'open'> {
  return Promise.race([
    client.closed,
    new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), ms)),
  ]);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function authCall(path: string, cookie: string, body: unknown = {}): Promise<Response> {
  return api(path, {
    method: 'POST',
    headers: { cookie, origin: BASE, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function userIdOf(cookie: string): Promise<string> {
  const body = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    user: { id: string };
  }>;
  const id = body.data?.user.id;
  if (!id) throw new Error('no user');
  return id;
}

/** The session row behind a cookie (its id), read as the admin role. */
async function sessionIdOf(userId: string, notIn: readonly string[] = []): Promise<string> {
  const rows = await withAdminDb((db) =>
    db.select({ id: session.id }).from(session).where(eq(session.userId, userId)),
  );
  const found = rows.map((r) => r.id).filter((id) => !notIn.includes(id));
  if (found.length !== 1) throw new Error(`expected one session, found ${found.length}`);
  return found[0] as string;
}

const ENDED = { code: SESSION_ENDED_CLOSE, reason: 'session ended' };

/**
 * Checks that `client`'s session no longer reaches anything: HTTP answers 401, a workspace frame
 * reaches only the `kept` sockets (of sessions still live), and the server closed the socket.
 */
async function expectCutOff(
  client: Client,
  cookie: string,
  org: string,
  kept: readonly Client[] = [],
): Promise<void> {
  expect((await get('/api/v1/me', cookie)).status).toBe(401);
  const marker: RealtimeMessage = { type: 'call.updated', data: { id: 'after-revoke' } };
  expect(await orgStub(org).broadcast(marker)).toBe(kept.length);
  for (const other of kept) expect(JSON.parse(await other.next())).toEqual(marker);
  expect(await closeWithin(client)).toEqual(ENDED);
  expect(client.received).not.toContain(JSON.stringify(marker));
}

function orgStub(orgId: string) {
  return env.ORG_REALTIME.get(env.ORG_REALTIME.idFromName(orgId));
}

let cookieA: string;
let cookieB: string;
let orgA: string;
let orgB: string;

beforeAll(async () => {
  cookieA = await signUp(uniqueEmail('rt-a'), 'Realtime A');
  cookieB = await signUp(uniqueEmail('rt-b'), 'Realtime B');
  orgA = await orgOf(cookieA);
  orgB = await orgOf(cookieB);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/v1/realtime', () => {
  it('answers 426 without an Upgrade: websocket header', async () => {
    const r = await api('/api/v1/realtime', { headers: { cookie: cookieA, origin: BASE } });
    expect(r.status).toBe(426);
  });

  it('answers 403 forbidden for a foreign Origin', async () => {
    const r = await upgrade({ cookie: cookieA, origin: 'https://evil.example' });
    expect(r.status).toBe(403);
    const body = (await r.json()) as Envelope<null>;
    expect(body.error?.code).toBe('forbidden');
  });

  it('answers 403 when Origin is missing', async () => {
    const r = await upgrade({ cookie: cookieA });
    expect(r.status).toBe(403);
  });

  it('opens for the mobile app, whose Origin is its app scheme', async () => {
    const r = await upgrade({ cookie: cookieA, origin: 'knoqra://' });
    expect(r.status).toBe(101);
    r.webSocket?.accept();
    r.webSocket?.close(1000, 'done');
  });

  it('refuses the Expo dev scheme here, where the environment does not trust it', async () => {
    const r = await upgrade({ cookie: cookieA, origin: 'exp://192.168.1.5:8081' });
    expect(r.status).toBe(403);
  });

  it('rejects bad upgrades before the session lookup (no cookie still gets 426 or 403)', async () => {
    expect((await api('/api/v1/realtime', { headers: { origin: BASE } })).status).toBe(426);
    expect((await upgrade({ origin: 'https://evil.example' })).status).toBe(403);
  });

  it('answers 401 without a session', async () => {
    const r = await upgrade({ origin: BASE });
    expect(r.status).toBe(401);
    const body = (await r.json()) as Envelope<null>;
    expect(body.error?.code).toBe('unauthenticated');
  });

  it('answers ping with pong', async () => {
    const client = await connect(cookieA);
    client.ws.send('ping');
    expect(await client.next()).toBe('pong');
    client.ws.close(1000, 'done');
  });

  it('broadcasts to every socket of the org and to no other org', async () => {
    // A fresh org, so no socket from an earlier test is still counted.
    const cookie = await signUp(uniqueEmail('rt-fresh'), 'Realtime Fresh');
    const org = await orgOf(cookie);
    const first = await connect(cookie);
    const second = await connect(cookie);
    const other = await connect(cookieB);

    const message: RealtimeMessage = { type: 'call.updated', data: { id: 'cl_1' } };
    expect(await orgStub(org).broadcast(message)).toBe(2);
    expect(JSON.parse(await first.next())).toEqual(message);
    expect(JSON.parse(await second.next())).toEqual(message);

    // Org B's first frame must be its own marker: it never saw org A's message.
    const marker: RealtimeMessage = { type: 'wallet.updated', data: { marker: true } };
    await orgStub(orgB).broadcast(marker);
    expect(JSON.parse(await other.next())).toEqual(marker);

    for (const c of [first, second, other]) c.ws.close(1000, 'done');
  });

  it('sends to one member only when the frame names a user', async () => {
    const cookie = await signUp(uniqueEmail('rt-user'), 'Realtime User');
    const org = await orgOf(cookie);
    const ownerId = (
      (await (await get('/api/v1/me', cookie)).json()) as Envelope<{ user: { id: string } }>
    ).data?.user.id as string;
    const mate = await signUpTeammate(org);
    const owner = await connect(cookie);
    const teammate = await connect(mate.cookie);

    const message: RealtimeMessage = { type: 'ext.test', data: { private: true } };
    expect(await orgStub(org).broadcast(message, ownerId)).toBe(1);
    expect(JSON.parse(await owner.next())).toEqual(message);

    // The teammate's first frame is the next org-wide one: the private frame never reached it.
    const marker: RealtimeMessage = { type: 'wallet.updated', data: { marker: true } };
    expect(await orgStub(org).broadcast(marker)).toBe(2);
    expect(JSON.parse(await teammate.next())).toEqual(marker);
    for (const c of [owner, teammate]) c.ws.close(1000, 'done');
  });

  it('disconnectUser closes only that member’s sockets in that workspace, with the membership-ended code', async () => {
    const cookie = await signUp(uniqueEmail('rt-cut'), 'Realtime Cut');
    const a = { cookie, org: await orgOf(cookie) };
    const mate = await signUpTeammate(a.org);
    const owner = await connect(a.cookie);
    const teammate = await connect(mate.cookie);
    // The teammate also holds a socket in their own workspace, which must stay open.
    const [own] = await withAdminDb((db) =>
      db
        .select({ organizationId: member.organizationId })
        .from(member)
        .where(and(eq(member.userId, mate.userId), ne(member.organizationId, a.org))),
    );
    await withAdminDb((db) =>
      db
        .update(session)
        .set({ activeOrganizationId: own?.organizationId as string })
        .where(eq(session.userId, mate.userId)),
    );
    const elsewhere = await connect(mate.cookie);

    expect(await orgStub(a.org).disconnectUser(mate.userId)).toBe(1);
    expect(await closeWithin(teammate)).toMatchObject({ code: MEMBERSHIP_ENDED_CODE });

    const marker: RealtimeMessage = { type: 'wallet.updated', data: { after: true } };
    expect(await orgStub(a.org).broadcast(marker)).toBe(1);
    expect(JSON.parse(await owner.next())).toEqual(marker);
    expect(await closeWithin(elsewhere, 300)).toBe('open');

    // An unknown user is a no-op.
    expect(await orgStub(a.org).disconnectUser('usr_nobody')).toBe(0);
    await disconnectUser(env as unknown as Env, a.org, 'usr_nobody');
    for (const c of [owner, elsewhere]) c.ws.close(1000, 'done');
  });

  it('ignores client messages other than ping', async () => {
    const client = await connect(cookieA);
    client.ws.send(JSON.stringify({ type: 'call.updated', data: { forged: true } }));
    const marker: RealtimeMessage = { type: 'voicemail.created', data: { marker: true } };
    await orgStub(orgA).broadcast(marker);
    expect(JSON.parse(await client.next())).toEqual(marker);
    client.ws.close(1000, 'done');
  });
});

// Each test signs up and in more than once (password hashing), which is slow on a busy machine.
describe('isRealtimeOriginAllowed', () => {
  const production = {
    BETTER_AUTH_URL: 'https://desk.example.com',
    APP_ENV: 'production',
  } as const;
  const development = { BETTER_AUTH_URL: 'http://localhost:8787', APP_ENV: 'development' } as const;

  it('lets the Desk origin and the mobile app scheme through', () => {
    expect(isRealtimeOriginAllowed('https://desk.example.com', production)).toBe(true);
    expect(isRealtimeOriginAllowed('knoqra://', production)).toBe(true);
    expect(isRealtimeOriginAllowed('knoqra://open', production)).toBe(true);
  });

  it('trusts exp:// only where Better Auth does (a local development API)', () => {
    expect(isRealtimeOriginAllowed('exp://192.168.1.5:8081', development)).toBe(true);
    expect(isRealtimeOriginAllowed('exp://192.168.1.5:8081', production)).toBe(false);
  });

  it('refuses every other web origin, even a trusted one, and an unknown scheme', () => {
    expect(isRealtimeOriginAllowed('https://evil.example', production)).toBe(false);
    expect(isRealtimeOriginAllowed('http://desk.example.com', production)).toBe(false);
    expect(isRealtimeOriginAllowed('https://desk.example.com.evil.example', production)).toBe(
      false,
    );
    expect(isRealtimeOriginAllowed('http://localhost:3000', development)).toBe(false);
    expect(isRealtimeOriginAllowed('other-app://', production)).toBe(false);
    expect(isRealtimeOriginAllowed('null', production)).toBe(false);
  });

  it('refuses a missing Origin', () => {
    expect(isRealtimeOriginAllowed(undefined, production)).toBe(false);
    expect(isRealtimeOriginAllowed('', production)).toBe(false);
  });
});

describe('realtime sockets end with their session', { timeout: 60_000 }, () => {
  // Each test uses a fresh account, so later tests keep a valid session.
  async function fresh(label: string) {
    const email = uniqueEmail(label);
    const cookie = await signUp(email, 'Realtime Session');
    const org = await orgOf(cookie);
    return { email, cookie, org, userId: await userIdOf(cookie) };
  }

  it('closes the socket when its session signs out', async () => {
    const a = await fresh('rt-signout');
    const client = await connect(a.cookie);
    expect((await authCall('/api/auth/sign-out', a.cookie)).status).toBe(200);
    await expectCutOff(client, a.cookie, a.org);
  });

  it('closes only the revoked session’s socket when one session is revoked', async () => {
    const a = await fresh('rt-revoke-one');
    const firstId = await sessionIdOf(a.userId);
    const other = await signIn(a.email);
    const gone = await connect(a.cookie);
    const kept = await connect(other);
    const [row] = await withAdminDb((db) =>
      db.select({ token: session.token }).from(session).where(eq(session.id, firstId)),
    );
    const r = await authCall('/api/auth/revoke-session', other, { token: row?.token });
    expect(r.status).toBe(200);
    // The other session still hears the workspace.
    await expectCutOff(gone, a.cookie, a.org, [kept]);
    expect(await closeWithin(kept, 300)).toBe('open');
    kept.ws.close(1000, 'done');
  });

  it('closes the other sessions’ sockets on sign out other devices', async () => {
    const a = await fresh('rt-revoke-others');
    const other = await signIn(a.email);
    const gone = await connect(a.cookie);
    const kept = await connect(other);
    expect((await authCall('/api/auth/revoke-other-sessions', other)).status).toBe(200);
    await expectCutOff(gone, a.cookie, a.org, [kept]);
    expect(await closeWithin(kept, 300)).toBe('open');
    kept.ws.close(1000, 'done');
  });

  it('closes every socket of the user on revoke-sessions', async () => {
    const a = await fresh('rt-revoke-all');
    const other = await signIn(a.email);
    const first = await connect(a.cookie);
    const second = await connect(other);
    expect((await authCall('/api/auth/revoke-sessions', a.cookie)).status).toBe(200);
    await expectCutOff(first, a.cookie, a.org);
    expect(await closeWithin(second)).toEqual(ENDED);
  });

  it('closes every socket of the user when the password is reset', async () => {
    const a = await fresh('rt-reset');
    const client = await connect(a.cookie);
    const before = sentEmails.length;
    await authPost('/api/auth/request-password-reset', {
      email: a.email,
      redirectTo: '/reset-password',
    });
    const text = sentEmails.slice(before).find((m) => m.to === a.email)?.text ?? '';
    const token = /\/reset-password#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    expect(token).toBeTruthy();
    const reset = await authPost('/api/auth/reset-password', {
      token,
      newPassword: 'a-brand-new-password-123',
    });
    expect(reset.status).toBe(200);
    await expectCutOff(client, a.cookie, a.org);
  });

  it('closes every socket of the user when the account is deleted', async () => {
    const a = await fresh('rt-delete');
    const other = await signIn(a.email);
    const first = await connect(a.cookie);
    const second = await connect(other);
    const r = await api('/api/v1/me', {
      method: 'DELETE',
      headers: { cookie: a.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(r.status).toBe(200);
    expect(await orgStub(a.org).broadcast({ type: 'channels.updated', data: {} })).toBe(0);
    for (const client of [first, second]) {
      expect(await closeWithin(client)).toEqual(ENDED);
    }
  });

  it('closes a socket opened in another workspace than the session’s active one', async () => {
    const a = await fresh('rt-mate-org');
    const mate = await signUpTeammate(a.org);
    const owner = await connect(a.cookie);
    const teammate = await connect(mate.cookie);
    // The teammate's session moves back to their own workspace: the socket stays in the first.
    const [own] = await withAdminDb((db) =>
      db
        .select({ organizationId: member.organizationId })
        .from(member)
        .where(and(eq(member.userId, mate.userId), ne(member.organizationId, a.org))),
    );
    await withAdminDb((db) =>
      db
        .update(session)
        .set({ activeOrganizationId: own?.organizationId as string })
        .where(eq(session.userId, mate.userId)),
    );
    expect((await authCall('/api/auth/sign-out', mate.cookie)).status).toBe(200);
    expect((await get('/api/v1/me', mate.cookie)).status).toBe(401);
    // Only the owner's socket is left in the workspace.
    const marker: RealtimeMessage = { type: 'wallet.updated', data: { owner: true } };
    expect(await orgStub(a.org).broadcast(marker)).toBe(1);
    expect(JSON.parse(await owner.next())).toEqual(marker);
    expect(await closeWithin(teammate)).toEqual(ENDED);
    expect(teammate.received).not.toContain(JSON.stringify(marker));
    owner.ws.close(1000, 'done');
  });

  it('stops sending to a socket once its session expires', async () => {
    const email = uniqueEmail('rt-expiry');
    await signUp(email, 'Realtime Expiry');
    // Not remembered: Better Auth does not extend such a session when it is used, so the expiry
    // set below is the one the socket is opened with.
    const signedIn = await authPost('/api/auth/sign-in/email', {
      email,
      password: PASSWORD,
      rememberMe: false,
    });
    expect(signedIn.status).toBe(200);
    const cookie = cookieHeader(signedIn);
    const userId = await userIdOf(cookie);
    const org = await orgOf(cookie);
    // Every session of this user ends in a moment (the sign-up session is never used again). The
    // margin leaves time to open the socket on a busy machine.
    const expiresAt = Date.now() + 4000;
    await withAdminDb((db) =>
      db
        .update(session)
        .set({ expiresAt: new Date(expiresAt) })
        .where(eq(session.userId, userId)),
    );
    const client = await connect(cookie);
    const before: RealtimeMessage = { type: 'wallet.updated', data: { before: true } };
    expect(await orgStub(org).broadcast(before)).toBe(1);
    expect(JSON.parse(await client.next())).toEqual(before);

    await sleep(Math.max(0, expiresAt - Date.now()) + 250);
    const after: RealtimeMessage = { type: 'call.updated', data: { id: 'after-expiry' } };
    expect(await orgStub(org).broadcast(after)).toBe(0);
    expect(await closeWithin(client)).toEqual(ENDED);
    expect(client.received).not.toContain(JSON.stringify(after));
  });
});

/**
 * Old session rows of `userId`, already expired: nothing deletes such rows, so they pile up, and
 * Better Auth's hooks for a user-wide sign-out see only the first 100 rows it reads.
 */
async function staleSessions(userId: string, count: number): Promise<void> {
  const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await withAdminDb((db) =>
    db.insert(session).values(
      Array.from({ length: count }, () => ({
        id: `stale-${crypto.randomUUID()}`,
        token: `stale-${crypto.randomUUID()}`,
        userId,
        expiresAt: past,
        createdAt: past,
        updatedAt: past,
      })),
    ),
  );
}

describe('ended sessions stay ended', { timeout: 90_000 }, () => {
  it('refuses an upgrade that reaches the object after its session was closed', async () => {
    const email = uniqueEmail('rt-race-session');
    const cookie = await signUp(email, 'Realtime Race');
    const org = await orgOf(cookie);
    const sessionId = await sessionIdOf(await userIdOf(cookie));
    // The revocation reaches the object first; the upgrade had read the session just before.
    await orgStub(org).closeSession(sessionId, Date.now() + 60_000);
    expect((await upgrade({ cookie, origin: BASE })).status).toBe(401);
  });

  it('refuses older sessions of a user whose sessions all ended, and accepts a newer one', async () => {
    const email = uniqueEmail('rt-race-user');
    const cookie = await signUp(email, 'Realtime Race User');
    const org = await orgOf(cookie);
    await orgStub(org).closeUser(await userIdOf(cookie), Date.now());
    expect((await upgrade({ cookie, origin: BASE })).status).toBe(401);
    const later = await signIn(email);
    const client = await connect(later);
    client.ws.close(1000, 'done');
  });

  it('closes a socket on password reset even past the first 100 session rows', async () => {
    const email = uniqueEmail('rt-many-reset');
    const first = await signUp(email, 'Realtime Many');
    const org = await orgOf(first);
    await staleSessions(await userIdOf(first), 120);
    const client = await connect(await signIn(email));
    const before = sentEmails.length;
    await authPost('/api/auth/request-password-reset', { email, redirectTo: '/reset-password' });
    const text = sentEmails.slice(before).find((m) => m.to === email)?.text ?? '';
    const token = /\/reset-password#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    const reset = await authPost('/api/auth/reset-password', {
      token,
      newPassword: 'a-brand-new-password-123',
    });
    expect(reset.status).toBe(200);
    expect(await orgStub(org).broadcast({ type: 'channels.updated', data: {} })).toBe(0);
    expect(await closeWithin(client)).toEqual(ENDED);
  });

  it('closes a socket on revoke-sessions even past the first 100 session rows', async () => {
    const email = uniqueEmail('rt-many-revoke');
    const first = await signUp(email, 'Realtime Many Revoke');
    const org = await orgOf(first);
    await staleSessions(await userIdOf(first), 120);
    const last = await signIn(email);
    const client = await connect(last);
    expect((await authCall('/api/auth/revoke-sessions', last)).status).toBe(200);
    expect(await orgStub(org).broadcast({ type: 'channels.updated', data: {} })).toBe(0);
    expect(await closeWithin(client)).toEqual(ENDED);
  });

  it('forgets ended sessions once they could no longer be used', async () => {
    const stub = orgStub(`org_records_${crypto.randomUUID()}`);
    await stub.closeSession('sess_old', Date.now() + 300);
    await stub.closeSession('sess_new', Date.now() + 60_000);
    const stored = () =>
      runInDurableObject(stub, async (_instance, state) => {
        const records = await state.storage.list({ prefix: 'ended-' });
        return { keys: [...records.keys()], alarm: await state.storage.getAlarm() };
      });
    expect((await stored()).keys).toHaveLength(2);
    await sleep(400);
    // The alarm may already have run by itself; running it again keeps the live record.
    await runDurableObjectAlarm(stub);
    const left = await stored();
    expect(left.keys).toEqual(['ended-session:sess_new']);
    expect(left.alarm).toBeGreaterThan(Date.now());
  });
});

describe('OrgRealtime upgrade', () => {
  const connectDirect = (headers: Record<string, string>) =>
    orgStub(`org_direct_${crypto.randomUUID()}`).fetch(
      new Request('https://do/connect', { headers: { upgrade: 'websocket', ...headers } }),
    );

  it('refuses a socket without a session, or with one already expired', async () => {
    const user = { [REALTIME_USER_HEADER]: 'user_direct' };
    const withSession = {
      ...user,
      [REALTIME_SESSION_HEADER]: 'sess_direct',
      [REALTIME_SESSION_CREATED_HEADER]: String(Date.now() - 60_000),
    };
    expect((await connectDirect(user)).status).toBe(400);
    expect((await connectDirect(withSession)).status).toBe(400);
    expect(
      (
        await connectDirect({
          ...user,
          [REALTIME_SESSION_HEADER]: 'sess_direct',
          [REALTIME_SESSION_EXPIRES_HEADER]: String(Date.now() + 60_000),
        })
      ).status,
    ).toBe(400);
    const expired = await connectDirect({
      ...withSession,
      [REALTIME_SESSION_EXPIRES_HEADER]: String(Date.now() - 1000),
    });
    expect(expired.status).toBe(401);
    const live = await connectDirect({
      ...withSession,
      [REALTIME_SESSION_EXPIRES_HEADER]: String(Date.now() + 60_000),
    });
    expect(live.status).toBe(101);
    live.webSocket?.accept();
    live.webSocket?.close(1000, 'done');
  });

  it('refuses an upgrade checked before a removal or pause, but not one checked after it', async () => {
    const stub = orgStub(`org_left_${crypto.randomUUID()}`);
    const upgrade = (userId: string, checkedAt: number | null) =>
      stub.fetch(
        new Request('https://do/connect', {
          headers: {
            upgrade: 'websocket',
            [REALTIME_USER_HEADER]: userId,
            [REALTIME_SESSION_HEADER]: `sess_${crypto.randomUUID()}`,
            [REALTIME_SESSION_CREATED_HEADER]: String(Date.now() - 60_000),
            [REALTIME_SESSION_EXPIRES_HEADER]: String(Date.now() + 60_000),
            ...(checkedAt === null ? {} : { [REALTIME_CHECKED_HEADER]: String(checkedAt) }),
          },
        }),
      );
    const checkedBefore = Date.now();
    await sleep(5);
    expect(await stub.disconnectUser('user_gone')).toBe(0);

    // The upgrade read the membership before the removal and arrived after it.
    expect((await upgrade('user_gone', checkedBefore)).status).toBe(403);
    expect((await upgrade('user_gone', null)).status).toBe(403);
    // Someone else in the workspace is not affected.
    const other = await upgrade('user_staying', checkedBefore);
    expect(other.status).toBe(101);
    other.webSocket?.accept();
    other.webSocket?.close(1000, 'done');

    // Added back: an upgrade checked after the removal connects at once.
    await sleep(5);
    const back = await upgrade('user_gone', Date.now());
    expect(back.status).toBe(101);
    back.webSocket?.accept();
    back.webSocket?.close(1000, 'done');

    // The record is short-lived: the alarm removes it once it ends.
    const left = await runInDurableObject(stub, async (_instance, state) => ({
      record: await state.storage.get<{ until: number }>('ended-left:user_gone'),
      alarm: await state.storage.getAlarm(),
    }));
    expect(left.record?.until).toBeGreaterThan(Date.now() + 60_000);
    expect(left.record?.until).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    expect(left.alarm).toBe(left.record?.until);
  });
});

describe('publish', () => {
  it('delivers through the org Durable Object', async () => {
    const client = await connect(cookieA);
    const message: RealtimeMessage = { type: 'voicemail.created', data: { id: 'vm_1' } };
    await publish(env, orgA, message);
    expect(JSON.parse(await client.next())).toEqual(message);
    client.ws.close(1000, 'done');
  });

  it('swallows a Durable Object failure and logs the org id only', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = {
      ORG_REALTIME: {
        idFromName: () => {
          throw new Error('namespace unavailable');
        },
      },
    } as unknown as Env;
    await expect(
      publish(broken, 'org_x', { type: 'call.updated', data: { secret: 'payload' } }),
    ).resolves.toBeUndefined();
    const line = String(spy.mock.calls.at(-1)?.[0]);
    const entry = JSON.parse(line) as Record<string, unknown>;
    expect(entry.msg).toBe('realtime.publish_failed');
    expect(entry.orgId).toBe('org_x');
    expect(line).not.toContain('payload');
  });
});
