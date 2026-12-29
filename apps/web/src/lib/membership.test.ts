// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { closeAction, createWorkspaceExit, isNoActiveOrg } from './membership';

describe('leaving a workspace whose membership ended', () => {
  it('reloads into the next workspace when the session still has one', async () => {
    const assign = vi.fn();
    const signOut = vi.fn(async () => undefined);
    const exit = createWorkspaceExit({
      dropVoice: vi.fn(),
      fetchMe: async () => ({}),
      signOut,
      assign,
    });
    expect(await exit()).toBe('reloaded');
    expect(assign).toHaveBeenCalledWith('/');
    expect(signOut).not.toHaveBeenCalled();
  });

  it('signs out cleanly when no workspace is left', async () => {
    const assign = vi.fn();
    const signOut = vi.fn(async () => undefined);
    const exit = createWorkspaceExit({
      dropVoice: vi.fn(),
      fetchMe: async () => {
        throw new ApiError(409, 'Select an organization you belong to.', 'no_active_org');
      },
      signOut,
      assign,
    });
    expect(await exit()).toBe('signed_out');
    expect(signOut).toHaveBeenCalledOnce();
    expect(assign).toHaveBeenCalledWith('/sign-in');
  });

  it('runs once however many requests fail together', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exit = createWorkspaceExit({
      dropVoice: vi.fn(),
      fetchMe: () => gate,
      signOut: async () => undefined,
      assign: vi.fn(),
    });
    const first = exit();
    expect(await exit()).toBe('busy');
    release();
    expect(await first).toBe('reloaded');
  });

  it('drops the voice line first, once, on the reload and sign-out paths', async () => {
    for (const noOrg of [false, true]) {
      const order: string[] = [];
      const exit = createWorkspaceExit({
        dropVoice: () => order.push('drop'),
        fetchMe: async () => {
          order.push('probe');
          if (noOrg) throw new ApiError(409, 'x', 'no_active_org');
        },
        signOut: async () => order.push('signOut'),
        assign: () => order.push('assign'),
      });
      await Promise.all([exit(), exit()]);
      expect(order).toEqual(
        noOrg ? ['drop', 'probe', 'signOut', 'assign'] : ['drop', 'probe', 'assign'],
      );
    }
  });

  it('tells an ended membership from other conflicts', () => {
    expect(isNoActiveOrg(new ApiError(409, 'x', 'no_active_org'))).toBe(true);
    expect(isNoActiveOrg(new ApiError(409, 'x', 'invalid_state'))).toBe(false);
    expect(isNoActiveOrg(new Error('x'))).toBe(false);
  });

  it('decides what a realtime close code means in one place', () => {
    expect(closeAction(4403)).toBe('leave');
    expect(closeAction(4402)).toBe('stop');
    expect(closeAction(1006)).toBe('reconnect');
    expect(closeAction(4001)).toBe('reconnect');
  });
});
