import { beforeEach, describe, expect, it, vi } from 'vitest';

const del = vi.hoisted(() => vi.fn());

vi.mock('./api', async (importOriginal) => {
  const original = await importOriginal<typeof import('./api')>();
  return { ...original, api: { DELETE: del } };
});

import { deleteAccount } from './account';
import { ApiError } from './api';

const deleted = { data: { data: { deleted: true }, error: null }, response: { status: 200 } };

describe('deleteAccount', () => {
  beforeEach(() => del.mockReset().mockResolvedValue(deleted));

  it('sends the password alone, and says it can ask for a two-factor code', async () => {
    await deleteAccount('pw');
    expect(del).toHaveBeenCalledWith('/api/v1/me', {
      body: { password: 'pw' },
      headers: { 'x-knoqra-delete-code': '1' },
    });
  });

  it('sends the code once there is one', async () => {
    await deleteAccount('pw', '123456');
    expect(del).toHaveBeenCalledWith('/api/v1/me', {
      body: { password: 'pw', code: '123456' },
      headers: { 'x-knoqra-delete-code': '1' },
    });
  });

  it("throws the API's answer when a code is needed", async () => {
    del.mockResolvedValue({
      data: undefined,
      error: { data: null, error: { code: 'invalid_two_factor_code', message: 'Enter a code.' } },
      response: { status: 400 },
    });
    const thrown = await deleteAccount('pw').catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ApiError);
    expect(thrown).toMatchObject({ status: 400, code: 'invalid_two_factor_code' });
  });
});
