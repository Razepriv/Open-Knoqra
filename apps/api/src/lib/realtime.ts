import type { OrgRealtime } from '../do/org-realtime';
import type { Env } from '../env';
import { logger } from './logger';

/** Header the Worker route sets, after authenticating, to tag a socket with its user. */
export const REALTIME_USER_HEADER = 'x-knoqra-user';
/** Header the Worker route sets with the id of the session that opened the socket. */
export const REALTIME_SESSION_HEADER = 'x-knoqra-session';
/** Header the Worker route sets with when that session expires, in milliseconds since 1970. */
export const REALTIME_SESSION_EXPIRES_HEADER = 'x-knoqra-session-expires';
/** Header the Worker route sets with when that session was created, in milliseconds since 1970. */
export const REALTIME_SESSION_CREATED_HEADER = 'x-knoqra-session-created';
/**
 * Header the Worker route sets with when it checked the caller's membership (and, on Cloud, their
 * seat), in milliseconds since 1970, so the object can refuse an upgrade checked before a removal.
 */
export const REALTIME_CHECKED_HEADER = 'x-knoqra-checked';

/**
 * Close code a socket gets when its session has ended: signed out, revoked, ended by a password
 * reset or an account deletion, or expired. The Desk reconnects after any close, and a session that
 * is gone gets no new socket.
 */
export const SESSION_ENDED_CLOSE = 4001;
export const SESSION_ENDED_REASON = 'session ended';

/**
 * Server-to-client realtime frames, sent as JSON. `message.updated` carries a whole `Message` (new
 * or changed: status, attachment stored, reaction); `conversation.updated` names a conversation
 * whose summary changed; `channels.updated` says a channel's status changed (Enable flows, sync).
 */
export type RealtimeMessage =
  | { type: 'call.updated'; data: unknown }
  | { type: 'wallet.updated'; data: unknown }
  | { type: 'voicemail.created'; data: unknown }
  | { type: 'message.updated'; data: { conversationId: string; message: unknown } }
  | { type: 'conversation.updated'; data: { conversationId: string } }
  | { type: 'channels.updated'; data: Record<string, never> }
  /**
   * A frame an edition's extension sends (`ext.<name>`). The core Desk hands it to the listeners
   * the extension registered (apps/web/src/lib/realtime.ts) and does nothing else with it.
   */
  | { type: `ext.${string}`; data: unknown };

/**
 * Sends `message` to every socket connected for the organization, or with `userId` only to that
 * member's sockets. Best effort: realtime is a notification channel, never the source of truth,
 * so a failure is logged (org id only, never the payload) and swallowed.
 */
export async function publish(
  env: Env,
  orgId: string,
  message: RealtimeMessage,
  opts: { userId?: string } = {},
): Promise<void> {
  try {
    const stub = env.ORG_REALTIME.get(env.ORG_REALTIME.idFromName(orgId));
    await stub.broadcast(message, opts.userId);
  } catch (error) {
    logger.error('realtime.publish_failed', { orgId, error });
  }
}

/** Calls the realtime object of each distinct workspace in `orgIds`; logs a failure, never throws. */
async function eachWorkspace(
  env: Env,
  orgIds: Iterable<string>,
  what: string,
  call: (stub: DurableObjectStub<OrgRealtime>) => Promise<unknown>,
): Promise<void> {
  for (const orgId of new Set(orgIds)) {
    try {
      await call(env.ORG_REALTIME.get(env.ORG_REALTIME.idFromName(orgId)));
    } catch (error) {
      // Org id only. Should this fail, the socket still stops hearing anything once its session's
      // expiry passes (OrgRealtime.broadcast).
      logger.error(what, { orgId, error });
    }
  }
}

/**
 * Closes the sockets one session opened, in each of `orgIds` (the workspaces it could have opened
 * one in), because the session has ended, and has each workspace refuse that session from now on
 * (until `expiresAt`, its expiry). Never throws: a failure is logged per workspace.
 */
export function closeSessionSockets(
  env: Env,
  orgIds: Iterable<string>,
  sessionId: string,
  expiresAt: number,
): Promise<void> {
  return eachWorkspace(env, orgIds, 'realtime.close_session_failed', (stub) =>
    stub.closeSession(sessionId, expiresAt),
  );
}

/**
 * Closes a user's sockets in each of `orgIds`, because every session they had at `endedBefore`
 * has ended (a password reset, revoke-sessions, an account deletion), and has each workspace refuse
 * those sessions from now on. A session created later is not affected. Never throws: a failure is
 * logged per workspace.
 */
export function closeUserSockets(
  env: Env,
  orgIds: Iterable<string>,
  userId: string,
  endedBefore: number,
): Promise<void> {
  return eachWorkspace(env, orgIds, 'realtime.close_user_failed', (stub) =>
    stub.closeUser(userId, endedBefore),
  );
}

/** The close code a socket gets when its user stops being a member of the workspace. */
export const MEMBERSHIP_ENDED_CODE = 4403;

/**
 * Closes every realtime socket `userId` holds on `orgId`, right after their membership ended (a
 * removal), so no further frames reach them. It also records the moment for a few minutes, so an
 * upgrade whose membership check ran before the removal but arrives after it is refused; a
 * reconnect checked later goes through the usual membership check, so a member added back can
 * connect at once. Editions pass their own `code`. Best effort: a failure is logged (org id only), never thrown.
 */
export async function disconnectUser(
  env: Env,
  orgId: string,
  userId: string,
  code: number = MEMBERSHIP_ENDED_CODE,
): Promise<void> {
  try {
    const stub = env.ORG_REALTIME.get(env.ORG_REALTIME.idFromName(orgId));
    await stub.disconnectUser(userId, code);
  } catch (error) {
    logger.error('realtime.disconnect_failed', { orgId, error });
  }
}
