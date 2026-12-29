import { DurableObject } from 'cloudflare:workers';
import { SESSION_EXPIRES_IN_SECONDS } from '../auth/session-lifetime';
import type { Env } from '../env';
import { logger } from '../lib/logger';
import {
  MEMBERSHIP_ENDED_CODE,
  REALTIME_CHECKED_HEADER,
  REALTIME_SESSION_CREATED_HEADER,
  REALTIME_SESSION_EXPIRES_HEADER,
  REALTIME_SESSION_HEADER,
  REALTIME_USER_HEADER,
  type RealtimeMessage,
  SESSION_ENDED_CLOSE,
  SESSION_ENDED_REASON,
} from '../lib/realtime';

/** What each socket keeps (its attachment): the session that opened it, its creation and expiry. */
interface SocketSession {
  sessionId: string;
  createdAt: number;
  expiresAt: number;
}

/** A session that ended: an upgrade for it is refused until `until` (its expiry). */
interface EndedSession {
  until: number;
}

/**
 * A user whose sessions all ended at `before`: an upgrade for a session created by then is refused
 * until `until`, when every such session has expired anyway.
 */
interface EndedUser {
  before: number;
  until: number;
}

/**
 * A user removed or paused here at `before`: an upgrade whose membership was checked by then is
 * refused until `until`. Short, because a later upgrade is checked again by the Worker route.
 */
interface LeftUser {
  before: number;
  until: number;
}

/** How long a removal or pause refuses upgrades checked before it. */
const LEFT_WINDOW_MS = 3 * 60 * 1000;

/** Tag of the sockets one session opened. User ids never contain a colon. */
const sessionTag = (sessionId: string) => `session:${sessionId}`;

/** Storage keys of the ended-session records; every one starts with `ENDED_PREFIX`. */
const ENDED_PREFIX = 'ended-';
const endedSessionKey = (sessionId: string) => `${ENDED_PREFIX}session:${sessionId}`;
const endedUserKey = (userId: string) => `${ENDED_PREFIX}user:${userId}`;
const leftUserKey = (userId: string) => `${ENDED_PREFIX}left:${userId}`;

/** `storage.delete` takes at most this many keys at once. */
const DELETE_BATCH = 128;

/** A finite number from a header, or NaN when the header is missing or not a number. */
function headerNumber(request: Request, name: string): number {
  const value = request.headers.get(name);
  return value ? Number(value) : Number.NaN;
}

/**
 * Fan-out hub for one organization (keyed `idFromName(orgId)`). Sockets use the hibernation API,
 * so an idle org costs nothing. The Worker route authenticates the caller and checks membership
 * before forwarding; this object is reachable only through its binding, never from the internet.
 *
 * Sockets are send-only from the server's side: the client's `ping` is answered by the runtime's
 * auto-response, and any other client frame is ignored. Nothing a client sends is trusted.
 *
 * A socket lives no longer than the session that opened it. Each one is tagged with its user and
 * its session and keeps the session's creation and expiry times: `broadcast` closes, instead of
 * sending to, a socket whose session has expired, and the auth layer calls `closeSession` (or
 * `closeUser` when all of a user's sessions end at once) the moment a session is signed out or
 * revoked. Both also store a record that `fetch` checks, so an upgrade that read the session just
 * before it ended, but arrives after the close, is refused too: the object handles one event at a
 * time, so either the socket exists when the close runs or the record exists when it arrives. The
 * alarm removes records once the sessions they name have expired.
 */
export class OrgRealtime extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected a WebSocket upgrade.', { status: 426 });
    }
    const userId = request.headers.get(REALTIME_USER_HEADER);
    const sessionId = request.headers.get(REALTIME_SESSION_HEADER);
    const expiresAt = headerNumber(request, REALTIME_SESSION_EXPIRES_HEADER);
    const createdAt = headerNumber(request, REALTIME_SESSION_CREATED_HEADER);
    if (!userId) return new Response('Missing user.', { status: 400 });
    if (!sessionId || !Number.isFinite(expiresAt) || !Number.isFinite(createdAt)) {
      return new Response('Missing session.', { status: 400 });
    }
    if (expiresAt <= Date.now()) return new Response('Session expired.', { status: 401 });
    if (await this.ended(userId, sessionId, createdAt)) {
      return new Response('Session ended.', { status: 401 });
    }
    // An upgrade without the stamp counts as checked long ago: refused while a removal is recent.
    const checked = headerNumber(request, REALTIME_CHECKED_HEADER);
    if (await this.left(userId, Number.isFinite(checked) ? checked : 0)) {
      return new Response('Membership ended.', { status: 403 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [userId, sessionTag(sessionId)]);
    server.serializeAttachment({ sessionId, createdAt, expiresAt } satisfies SocketSession);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Sends `message` to every connected socket, or with `userId` only to that user's sockets (each
   * socket is tagged with its user when accepted), and returns how many it reached. A socket whose
   * session has expired is closed instead, and one already closing is skipped.
   */
  async broadcast(message: RealtimeMessage, userId?: string): Promise<number> {
    const frame = JSON.stringify(message);
    const now = Date.now();
    let sent = 0;
    for (const ws of this.ctx.getWebSockets(userId)) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      if (!sessionLive(ws, now)) {
        endSocket(ws);
        continue;
      }
      try {
        ws.send(frame);
        sent += 1;
      } catch (error) {
        // A socket closing mid-broadcast must not stop the others.
        logger.warn('realtime.send_failed', { error });
      }
    }
    return sent;
  }

  /**
   * One session was signed out or revoked: refuses it until `expiresAt` (its expiry) and closes the
   * sockets it opened. Returns how many it closed.
   */
  async closeSession(sessionId: string, expiresAt: number): Promise<number> {
    if (expiresAt > Date.now()) {
      await this.remember(endedSessionKey(sessionId), { until: expiresAt } satisfies EndedSession);
    }
    return endSockets(this.ctx.getWebSockets(sessionTag(sessionId)));
  }

  /**
   * Every session the user had at `endedBefore` has ended: refuses those sessions and closes their
   * sockets. A session created later is not affected. Returns how many sockets it closed.
   */
  async closeUser(userId: string, endedBefore: number): Promise<number> {
    const key = endedUserKey(userId);
    const known = await this.ctx.storage.get<EndedUser>(key);
    const before = Math.max(known?.before ?? endedBefore, endedBefore);
    const until = before + SESSION_EXPIRES_IN_SECONDS * 1000;
    await this.remember(key, { before, until } satisfies EndedUser);
    return endSockets(this.ctx.getWebSockets(userId).filter((ws) => !createdAfter(ws, before)));
  }

  /**
   * The user's membership here ended, or their seat was paused: closes their sockets with `code` and
   * returns how many it closed. Also records the moment for a few minutes, so an upgrade the Worker
   * checked before it, but that arrives after the close, is refused. An upgrade checked later goes
   * through the Worker's membership and seat checks as usual, so a member added back, or whose seat
   * returns, connects at once.
   */
  async disconnectUser(userId: string, code: number = MEMBERSHIP_ENDED_CODE): Promise<number> {
    const key = leftUserKey(userId);
    const known = await this.ctx.storage.get<LeftUser>(key);
    const before = Math.max(known?.before ?? 0, Date.now());
    await this.remember(key, { before, until: before + LEFT_WINDOW_MS } satisfies LeftUser);
    let closed = 0;
    for (const ws of this.ctx.getWebSockets(userId)) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      try {
        ws.close(
          code,
          code === MEMBERSHIP_ENDED_CODE ? 'membership ended' : 'closed by the workspace',
        );
        closed += 1;
      } catch {
        // Already closing: nothing to do.
      }
    }
    return closed;
  }

  /** Removes the records whose sessions have all expired, then waits for the next one. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const records = await this.ctx.storage.list<{ until: number }>({ prefix: ENDED_PREFIX });
    const done: string[] = [];
    let next: number | null = null;
    for (const [key, record] of records) {
      if (record.until <= now) done.push(key);
      else next = next === null ? record.until : Math.min(next, record.until);
    }
    for (let i = 0; i < done.length; i += DELETE_BATCH) {
      await this.ctx.storage.delete(done.slice(i, i + DELETE_BATCH));
    }
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** Client frames carry no authority; only the auto-responded `ping` has a meaning. */
  override async webSocketMessage(): Promise<void> {
    // Deliberately ignored.
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    closeQuietly(ws, code);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    closeQuietly(ws, 1011);
  }

  /** Whether this session was closed here before: by itself, or with all of its user's sessions. */
  private async ended(userId: string, sessionId: string, createdAt: number): Promise<boolean> {
    const found = await this.ctx.storage.get<EndedSession | EndedUser>([
      endedSessionKey(sessionId),
      endedUserKey(userId),
    ]);
    if (found.has(endedSessionKey(sessionId))) return true;
    const user = found.get(endedUserKey(userId)) as EndedUser | undefined;
    return user !== undefined && createdAt <= user.before;
  }

  /** Whether the user was removed or paused here after the Worker checked this upgrade. */
  private async left(userId: string, checkedAt: number): Promise<boolean> {
    const record = await this.ctx.storage.get<LeftUser>(leftUserKey(userId));
    return record !== undefined && record.until > Date.now() && checkedAt <= record.before;
  }

  /** Stores a record and makes sure the alarm runs no later than its end. */
  private async remember(key: string, record: EndedSession | EndedUser | LeftUser): Promise<void> {
    await this.ctx.storage.put(key, record);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > record.until) await this.ctx.storage.setAlarm(record.until);
  }
}

/** Whether the socket's session is still within its expiry. One without a session fails closed. */
function sessionLive(ws: WebSocket, now: number): boolean {
  const attached = ws.deserializeAttachment() as Partial<SocketSession> | null;
  return typeof attached?.expiresAt === 'number' && attached.expiresAt > now;
}

/** Whether the socket's session was created after `time`. One without a session counts as older. */
function createdAfter(ws: WebSocket, time: number): boolean {
  const attached = ws.deserializeAttachment() as Partial<SocketSession> | null;
  return typeof attached?.createdAt === 'number' && attached.createdAt > time;
}

/** Closes the socket because its session has ended. */
function endSocket(ws: WebSocket): void {
  try {
    ws.close(SESSION_ENDED_CLOSE, SESSION_ENDED_REASON);
  } catch {
    // Already closed: nothing to do.
  }
}

/** Closes each socket still open because its session has ended. Returns how many. */
function endSockets(sockets: WebSocket[]): number {
  let closed = 0;
  for (const ws of sockets) {
    if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
    endSocket(ws);
    closed += 1;
  }
  return closed;
}

/** Completes the close handshake; 1005/1006 are reserved and may not be sent, so map them to 1000. */
function closeQuietly(ws: WebSocket, code: number): void {
  const sendable = code === 1005 || code === 1006 ? 1000 : code;
  try {
    ws.close(sendable, 'closing');
  } catch {
    // Already closed: nothing to do.
  }
}
