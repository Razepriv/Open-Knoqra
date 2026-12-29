import { describe, expect, it } from 'vitest';
import { capabilityTiles, type PhoneNumber } from './numbers';

const base: PhoneNumber = {
  id: 'num_1',
  e164: '+12025550100',
  provider: 'fake',
  status: 'active',
  capabilities: { voice: true, sms: true, mms: false, whatsapp: false },
  tenDlcStatus: 'registered',
  whatsappStatus: 'none',
  assignedUse: 'calls_and_messages',
  lastSyncedAt: null,
};
const pass = (id: string) => ({ id, status: 'pass' as const, detail: 'ok' });

describe('capabilityTiles', () => {
  it('marks voice, sms ready and mms, whatsapp not', () => {
    const tiles = capabilityTiles(
      [pass('number'), pass('ten_dlc'), { id: 'whatsapp', status: 'fail', detail: 'No WhatsApp.' }],
      [base],
    );
    expect(tiles.map((tile) => [tile.id, tile.ready])).toEqual([
      ['voice', true],
      ['sms', true],
      ['mms', false],
      ['whatsapp', false],
    ]);
    expect(tiles[3]?.reason).toBe('No WhatsApp.');
  });

  it('needs an assigned number for messaging', () => {
    const tiles = capabilityTiles([pass('ten_dlc')], [{ ...base, assignedUse: 'calls' }]);
    expect(tiles[1]?.ready).toBe(false);
    expect(tiles[1]?.reason).toBe('Assign a number for messages first.');
  });

  it('says other countries send and US phones wait for US registration, by its status', () => {
    const reason = (status: 'pending' | 'fail' | 'pass') =>
      capabilityTiles([{ id: 'ten_dlc', status, detail: 'x' }], [base])[1];
    expect(reason('pending')).toMatchObject({
      ready: true,
      reason:
        'Texts to Canada and other countries send. Texts to US phones need US registration: pending.',
    });
    expect(reason('fail')?.reason).toContain('US registration: not started.');
    expect(reason('pass')?.reason).toBe('Texts to Canada, the US and other countries send.');
  });

  it('marks SMS not ready when the server holds back every text, without other-country words', () => {
    const tiles = capabilityTiles(
      [{ id: 'ten_dlc', status: 'pending', detail: 'x' }],
      [base],
      true,
    );
    expect(tiles[1]).toMatchObject({
      id: 'sms',
      ready: false,
      reason: "Texts people send you arrive here. Sending texts isn't available yet.",
    });
    expect(tiles[1]?.reason).not.toMatch(/Canada|other countries/);
    // Voice is untouched.
    expect(tiles[0]?.id).toBe('voice');
  });
});
