import { describe, expect, it } from 'vitest';
import { canManage, hasRole, isOwner, rolesOf } from '../src/lib/roles';

describe('member roles', () => {
  it('reads every comma-separated role, ignoring spaces and blanks', () => {
    expect(rolesOf('member, admin')).toEqual(['member', 'admin']);
    expect(rolesOf('owner,,')).toEqual(['owner']);
    expect(hasRole('member, admin', 'admin')).toBe(true);
    expect(isOwner('admin,owner')).toBe(true);
    expect(isOwner('member')).toBe(false);
    expect(canManage('member , admin')).toBe(true);
    expect(canManage('member')).toBe(false);
  });
});
