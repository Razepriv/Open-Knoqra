// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PhoneNumber } from '../../lib/numbers';
import { linkableNumbers, WhatsAppLinkCard } from './whatsapp-link-card';

/** The QR library draws on a canvas, which jsdom lacks: its output is not what these tests check. */
const qr = vi.hoisted(() => ({ links: [] as string[] }));
vi.mock('qrcode', () => ({
  toDataURL: async (text: string) => {
    qr.links.push(text);
    return `data:image/png;base64,${btoa(text)}`;
  },
  toString: async () => '<svg></svg>',
}));

function number(patch: Partial<PhoneNumber> & { whatsapp?: boolean } = {}): PhoneNumber {
  const { whatsapp = true, ...rest } = patch;
  return {
    id: 'pn_1',
    e164: '+12025550100',
    provider: 'telnyx',
    status: 'active',
    capabilities: { voice: true, sms: true, mms: false, whatsapp },
    tenDlcStatus: 'registered',
    whatsappStatus: whatsapp ? 'approved' : 'none',
    assignedUse: 'calls_and_messages',
    lastSyncedAt: null,
    ...rest,
  };
}

afterEach(() => {
  cleanup();
  qr.links.length = 0;
});

describe('WhatsAppLinkCard', () => {
  it('shows nothing without a WhatsApp number', () => {
    const { container } = render(<WhatsAppLinkCard numbers={[number({ whatsapp: false })]} />);
    expect(container.innerHTML).toBe('');
    expect(linkableNumbers([number({ status: 'inactive' })])).toEqual([]);
  });

  it('shows the wa.me link, the QR code and the button snippet for a WhatsApp number', async () => {
    render(<WhatsAppLinkCard numbers={[number()]} />);
    const link = screen.getByLabelText('Link') as HTMLInputElement;
    expect(link.value).toBe('https://wa.me/12025550100?text=Hi%2C%20I%20have%20a%20question.');
    const snippet = screen.getByLabelText('Button for your website') as HTMLTextAreaElement;
    expect(snippet.value).toContain(`href="${link.value}"`);
    expect(snippet.value).toContain('Message us on WhatsApp');
    expect(snippet.value).not.toMatch(/<script/i);
    const image = await screen.findByAltText(/QR code that opens a WhatsApp chat/);
    expect(image.getAttribute('src')).toContain('data:image/png');
    expect(atob(image.getAttribute('src')?.split(',')[1] ?? '')).toBe(link.value);
  });

  it('follows the text as it is edited and drops it when empty', async () => {
    render(<WhatsAppLinkCard numbers={[number()]} />);
    const text = screen.getByLabelText('What the message starts with');
    fireEvent.change(text, { target: { value: 'Book a table' } });
    const link = screen.getByLabelText('Link') as HTMLInputElement;
    expect(link.value).toBe('https://wa.me/12025550100?text=Book%20a%20table');
    fireEvent.change(text, { target: { value: '' } });
    expect(link.value).toBe('https://wa.me/12025550100');
    // The code follows the link: the image the mock drew holds the link it was given.
    await waitFor(() => {
      const src = screen.getByAltText(/QR code/).getAttribute('src') ?? '';
      expect(atob(src.split(',')[1] ?? '')).toBe(link.value);
    });
  });

  it('refuses text that is too long and gives no link', () => {
    render(<WhatsAppLinkCard numbers={[number()]} />);
    fireEvent.change(screen.getByLabelText('What the message starts with'), {
      target: { value: 'a'.repeat(301) },
    });
    expect(screen.getByText('Keep the text to 300 characters.')).toBeTruthy();
    expect((screen.getByLabelText('Link') as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('button', { name: 'Copy link' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('copies the link', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<WhatsAppLinkCard numbers={[number()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        'https://wa.me/12025550100?text=Hi%2C%20I%20have%20a%20question.',
      ),
    );
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
  });

  it('downloads the QR code as SVG and PNG', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const names: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    render(<WhatsAppLinkCard numbers={[number()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'SVG' }));
    fireEvent.click(screen.getByRole('button', { name: 'PNG' }));
    await waitFor(() =>
      expect(names).toEqual(['whatsapp-12025550100.svg', 'whatsapp-12025550100.png']),
    );
    click.mockRestore();
  });
});
