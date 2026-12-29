// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelStatus } from '../../lib/inbox';
import type { PhoneLine } from '../../lib/setup';

/**
 * The Inbox's channels bar for a workspace with no number yet, and for a member: where the edition
 * has a WhatsApp signup of its own, WhatsApp opens its Enable dialog (the signup gives the
 * workspace its connection) while SMS still points to getting a number; without one, both point
 * to a number. A member is told who can enable WhatsApp.
 */
const state = vi.hoisted(() => ({
  line: 'get_number' as PhoneLine,
  editionSignup: true,
  reason: 'no_connection' as ChannelStatus['enable']['reason'],
}));

vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  Link: ({ to, children, ...rest }: { to: string; children: ReactNode; 'aria-label'?: string }) => (
    <a href={to} aria-label={rest['aria-label']}>
      {children}
    </a>
  ),
}));
vi.mock('../../extensions', async (importActual) => ({
  ...(await importActual<typeof import('../../extensions')>()),
  deskSlot: (slot: string) =>
    slot === 'WhatsAppSignup' && state.editionSignup ? () => null : null,
}));
vi.mock('../../lib/inbox', () => {
  const channel = (name: 'sms' | 'whatsapp'): ChannelStatus => ({
    channel: name,
    state: 'not_enabled',
    address: null,
    displayName: null,
    detail: '',
    sandbox: false,
    enable: { available: false, reason: state.reason },
    registration: null,
  });
  return {
    useSenders: () => ({ data: undefined }),
    useChannels: () => ({
      isPending: false,
      data: { sms: channel('sms'), whatsapp: channel('whatsapp') },
    }),
    useTemplates: () => ({ data: undefined }),
  };
});
vi.mock('../../lib/api', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/api')>()),
  useMe: () => ({ data: undefined }),
}));
vi.mock('../../lib/setup', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/setup')>()),
  usePhoneLine: () => ({ line: state.line, pending: false }),
}));
vi.mock('./whatsapp-enable-dialog', () => ({
  WhatsAppEnableDialog: () => <div>WhatsApp enable dialog</div>,
}));
vi.mock('./sms-enable-dialog', () => ({ SmsEnableDialog: () => <div>SMS enable dialog</div> }));

import { ChannelsBar } from './channels-bar';

beforeEach(() => {
  state.line = 'get_number';
  state.editionSignup = true;
  state.reason = 'no_connection';
});
afterEach(cleanup);

describe('the channels bar without a number', () => {
  it('opens the WhatsApp dialog where the edition signs WhatsApp up itself, and keeps Get a number for SMS', () => {
    render(<ChannelsBar />);
    const sms = screen.getByRole('link', { name: /SMS: not enabled/ });
    expect(sms.getAttribute('href')).toBe('/numbers');
    expect(screen.queryByRole('link', { name: /WhatsApp/ })).toBeNull();
    const whatsapp = screen.getByRole('button', { name: /WhatsApp/ });
    expect(whatsapp.textContent).toContain('Enable');
    fireEvent.click(whatsapp);
    expect(screen.getByText('WhatsApp enable dialog')).toBeTruthy();
  });

  it('points both channels to a number where the edition has no WhatsApp signup', () => {
    state.editionSignup = false;
    render(<ChannelsBar />);
    expect(screen.getByRole('link', { name: /WhatsApp: not enabled/ })).toBeTruthy();
    expect(screen.getByRole('link', { name: /SMS: not enabled/ })).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('the channels bar for a member', () => {
  it('says who can enable WhatsApp, and offers no action', () => {
    state.reason = 'not_manager';
    state.line = 'edition_number';
    render(<ChannelsBar />);
    expect(screen.getByText('Ask an owner or admin to enable WhatsApp.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says nothing more to an owner or admin', () => {
    state.reason = 'ok';
    state.line = 'edition_number';
    render(<ChannelsBar />);
    expect(screen.queryByText(/Ask an owner or admin/)).toBeNull();
  });
});
