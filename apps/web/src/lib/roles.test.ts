import { describe, expect, it } from 'vitest';
import { isOwner, isOwnerOrAdmin, rolesOf } from './roles';

describe('Desk roles', () => {
  it('splits comma-separated roles', () => {
    expect(rolesOf('member, admin')).toEqual(['member', 'admin']);
    expect(rolesOf(undefined)).toEqual([]);
  });

  it('treats any listed manager role as a manager', () => {
    expect(isOwnerOrAdmin('member,admin')).toBe(true);
    expect(isOwnerOrAdmin('owner')).toBe(true);
    expect(isOwnerOrAdmin('member')).toBe(false);
    expect(isOwnerOrAdmin(undefined)).toBe(false);
    expect(isOwner('admin, owner')).toBe(true);
    expect(isOwner('admin')).toBe(false);
  });
});
