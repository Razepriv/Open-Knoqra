// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PhoneNumber } from '../../lib/numbers';

vi.mock('qrcode', () => ({
  toDataURL: async (text: string) => `data:image/png;base64,${btoa(text)}`,
  toString: async () => '<svg></svg>',
}));
const state = vi.hoisted(() => ({ numbers: undefined as PhoneNumber[] | undefined }));
vi.mock('../../lib/numbers', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/numbers')>()),
  useNumbers: () => ({ data: state.numbers }),
}));

import { WhatsAppLinkSection } from './whatsapp-link-section';

const number = (id: string, whatsapp: boolean, e164: string): PhoneNumber => ({
  id,
  e164,
  provider: 'telnyx',
  status: 'active',
  capabilities: { voice: true, sms: true, mms: false, whatsapp },
  tenDlcStatus: 'registered',
  whatsappStatus: whatsapp ? 'approved' : 'none',
  assignedUse: 'calls_and_messages',
  lastSyncedAt: null,
});

afterEach(() => {
  cleanup();
  state.numbers = undefined;
});

describe('the WhatsApp link in Settings', () => {
  it('is on the Settings page, for a signed-in member', () => {
    const settings = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../routes/_app/settings.tsx'),
      'utf8',
    );
    expect(settings).toMatch(/\{me\.data \? <WhatsAppLinkSection \/> : null\}/);
  });

  it('shows one link and QR card per WhatsApp number, under its own heading', () => {
    state.numbers = [
      number('pn_1', true, '+12025550100'),
      number('pn_2', true, '+12025550101'),
      number('pn_3', false, '+12025550102'),
    ];
    render(<WhatsAppLinkSection />);
    const section = screen.getByRole('region', { name: 'Let people message you first' });
    expect(section.id).toBe('whatsapp-link');
    expect(screen.getByTestId('whatsapp-link-pn_1')).toBeTruthy();
    expect(screen.getByTestId('whatsapp-link-pn_2')).toBeTruthy();
    expect(screen.queryByTestId('whatsapp-link-pn_3')).toBeNull();
  });

  it('shows nothing without a WhatsApp number, or while numbers load', () => {
    const { container, rerender } = render(<WhatsAppLinkSection />);
    expect(container.innerHTML).toBe('');
    state.numbers = [number('pn_3', false, '+12025550102')];
    rerender(<WhatsAppLinkSection />);
    expect(container.innerHTML).toBe('');
  });
});
