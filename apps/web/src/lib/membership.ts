import { ApiError, fetchMe } from './api';
import { notifyVoiceDisconnected } from './voice-events';

/** The realtime close code the API sends when the user's membership ended (apps/api/src/lib/realtime.ts). */
export const MEMBERSHIP_ENDED_CODE = 4403;

/**
 * The close code an edition sends when it paused the user's access to this workspace while they
 * stay a member (KNOQRA Cloud: no seat for them). Their requests answer 402 until it ends.
 */
export const ACCESS_PAUSED_CODE = 4402;

/**
 * What the Desk does after the realtime socket closes with this code: `leave` is terminal (open the
 * next workspace or sign out); `stop` stays in the workspace without reconnecting, since the API
 * refuses the socket until access returns (the edition's notice says why); `reconnect` is the
 * ordinary retry. A new terminal code goes here.
 */
export function closeAction(code: number): 'leave' | 'stop' | 'reconnect' {
  if (code === MEMBERSHIP_ENDED_CODE) return 'leave';
  if (code === ACCESS_PAUSED_CODE) return 'stop';
  return 'reconnect';
}

export function isNoActiveOrg(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === 'no_active_org';
}

export interface LeaveDeps {
  /** Disconnect the browser's voice line, so it is not left registered on the old workspace. */
  dropVoice: () => void;
  fetchMe: () => Promise<unknown>;
  signOut: () => Promise<unknown>;
  assign: (url: string) => void;
}

/**
 * Leaving a workspace the user is no longer in (removed, or the workspace closed). The API already
 * moved the session to their next workspace, so a full load opens it and drops every cached query.
 * The voice line is dropped first, explicitly: a hard navigation does not run React cleanup, so
 * the login would otherwise stay registered until unload (and through the sign-out request). With
 * no workspace left it signs out cleanly. Runs once, however many requests fail together.
 */
export function createWorkspaceExit(
  deps: LeaveDeps,
): () => Promise<'reloaded' | 'signed_out' | 'busy'> {
  let leaving = false;
  return async () => {
    if (leaving) return 'busy';
    leaving = true;
    deps.dropVoice();
    try {
      await deps.fetchMe();
    } catch (error) {
      if (isNoActiveOrg(error)) {
        await deps.signOut().catch(() => undefined);
        deps.assign('/sign-in');
        return 'signed_out';
      }
    }
    deps.assign('/');
    return 'reloaded';
  };
}

/** The Desk's one exit; the sign-in client loads on first use. */
export const leaveEndedWorkspace = createWorkspaceExit({
  dropVoice: notifyVoiceDisconnected,
  fetchMe,
  signOut: async () => (await import('./auth')).authClient.signOut(),
  assign: (url) => window.location.assign(url),
});
