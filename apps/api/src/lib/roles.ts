const MANAGER_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);

/** The roles in a member row's `role`, which Better Auth may store as several comma-separated values. */
export const rolesOf = (role: string): string[] =>
  role
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);

export const hasRole = (role: string, wanted: string): boolean => rolesOf(role).includes(wanted);

export const isOwner = (role: string): boolean => hasRole(role, 'owner');

/**
 * Owners and admins manage provider settings: the voice connection, messaging senders and
 * templates. A member row may list several comma-separated roles.
 */
export const canManage = (role: string): boolean => rolesOf(role).some((r) => MANAGER_ROLES.has(r));
