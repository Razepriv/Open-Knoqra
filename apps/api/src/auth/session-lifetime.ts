/**
 * How long a Better Auth session lives after it was last refreshed. This is Better Auth's own
 * default, set explicitly in `createAuth` so other code can rely on it: the realtime object keeps
 * its record of a user whose sessions all ended this long, after which every such session has
 * expired anyway (an ended session is never refreshed again).
 */
export const SESSION_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;
