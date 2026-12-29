const MANAGER_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);

/** The roles in a member's role string, which may list several comma-separated values. */
export function rolesOf(role: string | undefined): string[] {
  return (role ?? '')
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
}

/** Owners and admins change caps, add credit, set up voice and manage the team. */
export function isOwnerOrAdmin(role: string | undefined): boolean {
  return rolesOf(role).some((r) => MANAGER_ROLES.has(r));
}

export function isOwner(role: string | undefined): boolean {
  return rolesOf(role).includes('owner');
}
