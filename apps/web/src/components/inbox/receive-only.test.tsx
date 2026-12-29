// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelStatus, Conversation, ConversationDetail } from '../../lib/inbox';
import type { PhoneNumber } from '../../lib/numbers';
import type { Setup } from '../../lib/setup';

/**
 * SMS that only receives (every SMS sender holds back every text, per the senders list): the
 * Desk says so in the Inbox's channels bar, on a paused SMS row and in the new message dialog,
 * and changes nothing while the answer is unknown.
 */
const state = vi.hoisted(() => ({
  senders: undefined as undefined | { channel: string; holdsEverySend?: boolean }[],
}));

vi.mock('@knoqra/ui', async (importActual) => ({
  ...(await importActual<typeof import('@knoqra/ui')>()),
  Reveal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@tanstack/react-router', async (importActual) => ({
  ...(await importActual<typeof import('@tanstack/react-router')>()),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock('../../lib/inbox', () => {
  const sms: ChannelStatus = {
    channel: 'sms',
    state: 'pending',
    address: '+12025550100',
    displayName: null,
    detail: 'US registration pending',
    sandbox: false,
    enable: { available: false, reason: 'not_manager' },
    registration: null,
  };
  return {
    useSenders: () => ({
      data: state.senders ? { items: state.senders, sandboxAvailable: false } : undefined,
    }),
    useChannels: () => ({
      isPending: false,
      data: { sms, whatsapp: { ...sms, channel: 'whatsapp', state: 'not_enabled', address: null } },
    }),
    useTemplates: () => ({ data: undefined }),
    conversationKey: (id: string) => ['conversation', id],
    useOpenConversation: () => ({ isPending: false, mutateAsync: vi.fn() }),
  };
});
vi.mock('../../lib/api', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/api')>()),
  useMe: () => ({ data: undefined }),
}));
vi.mock('../../lib/setup', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/setup')>()),
  usePhoneLine: () => ({ line: 'edition_number', pending: false }),
}));
vi.mock('../../lib/contacts', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/contacts')>()),
  useContacts: () => ({ isPending: false, data: { pages: [{ items: [] }] } }),
  useCreateContact: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

import { CapabilityTiles } from '../numbers/capability-tiles';
import { ChannelsBar } from './channels-bar';
import { Composer } from './composer';
import { NewThreadDialog } from './new-thread-dialog';
import { ThreadRow } from './thread-row';

afterEach(() => {
  cleanup();
  state.senders = undefined;
});

const HELD = [{ channel: 'sms', holdsEverySend: true }];
const RECEIVE_ONLY_LINE = "Texts people send you arrive here. Sending texts isn't available yet.";

describe('the channels bar', () => {
  it('says SMS only receives when every text is held', () => {
    state.senders = HELD;
    render(<ChannelsBar />);
    expect(screen.getByText("Receive only · texts can't be sent yet")).toBeTruthy();
    expect(screen.queryByText(/Other countries send/)).toBeNull();
  });

  it('keeps its usual words while the answer is unknown or texts still go out', () => {
    for (const senders of [undefined, [{ channel: 'sms', holdsEverySend: false }]]) {
      state.senders = senders;
      render(<ChannelsBar />);
      expect(screen.getByText('Other countries send · US registration pending')).toBeTruthy();
      cleanup();
    }
  });
});

describe('a paused SMS row', () => {
  const conversation: Conversation = {
    id: 'cv_1',
    channel: 'sms',
    contact: { id: 'ct_1', displayName: 'Omar Haddad', phone: '+12025550187', company: null },
    lastActivityAt: '2026-11-11T09:58:00Z',
    lastInboundAt: '2026-11-11T09:58:00Z',
    lastMessagePreview: 'Hi',
    lastMessageDirection: 'inbound',
    lastMessageStatus: 'received',
    unreadCount: 0,
    composer: { mode: 'paused', reason: 'registration_pending', windowExpiresAt: null },
  };
  const now = new Date('2026-11-11T10:00:00Z');

  it('says receive only when every text is held', () => {
    render(
      <ul>
        <ThreadRow
          conversation={conversation}
          selected={false}
          now={now}
          onSelect={() => {}}
          receiveOnly
        />
      </ul>,
    );
    expect(screen.getByText('Receive only')).toBeTruthy();
    expect(screen.queryByText('Sending paused')).toBeNull();
  });

  it('keeps "Sending paused" otherwise, and on WhatsApp', () => {
    render(
      <ul>
        <ThreadRow conversation={conversation} selected={false} now={now} onSelect={() => {}} />
        <ThreadRow
          conversation={{ ...conversation, id: 'cv_2', channel: 'whatsapp' }}
          selected={false}
          now={now}
          onSelect={() => {}}
          receiveOnly
        />
      </ul>,
    );
    expect(screen.getAllByText('Sending paused')).toHaveLength(2);
  });
});

describe('the new message dialog', () => {
  it('marks SMS receive only and says why, without taking the choice away', () => {
    state.senders = HELD;
    render(<NewThreadDialog open onOpenChange={() => {}} onOpened={() => {}} />);
    const sms = screen.getByRole('radio', { name: /SMS/ });
    expect((sms as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByText(RECEIVE_ONLY_LINE)).toBeTruthy();
    expect(sms.getAttribute('aria-describedby')).toBe(
      screen.getByText(RECEIVE_ONLY_LINE).getAttribute('id'),
    );
    // On WhatsApp the note goes.
    fireEvent.click(screen.getByRole('radio', { name: /WhatsApp/ }));
    expect(screen.queryByText(RECEIVE_ONLY_LINE)).toBeNull();
  });

  it('says nothing more while the answer is unknown', () => {
    render(<NewThreadDialog open onOpenChange={() => {}} onOpened={() => {}} />);
    expect(screen.queryByText(RECEIVE_ONLY_LINE)).toBeNull();
    expect(screen.queryByText('Receive only')).toBeNull();
  });
});

describe('the reply box of a paused SMS conversation', () => {
  const detail = {
    id: 'cv_1',
    channel: 'sms',
    contact: { id: 'ct_1', displayName: 'Omar Haddad', phone: '+12025550187', company: null },
    lastActivityAt: '2026-11-11T09:58:00Z',
    lastInboundAt: '2026-11-11T09:58:00Z',
    lastMessagePreview: 'Hi',
    lastMessageDirection: 'inbound',
    lastMessageStatus: 'received',
    unreadCount: 0,
    composer: { mode: 'paused', reason: 'registration_pending', windowExpiresAt: null },
    sender: null,
  } as ConversationDetail;
  const box = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Composer conversation={detail} onManageTemplates={() => {}} />
      </QueryClientProvider>,
    );

  it('says texts cannot be sent from this number when every text is held', () => {
    state.senders = HELD;
    box();
    expect(screen.getByText("Texts can't be sent from this number yet")).toBeTruthy();
    expect(screen.queryByText(/Canada and other countries/)).toBeNull();
  });

  it('keeps its usual words while the answer is unknown', () => {
    box();
    expect(screen.getByText('Texts to US phones are on hold')).toBeTruthy();
  });
});

describe('the capability tiles of the Numbers page', () => {
  const number: PhoneNumber = {
    id: 'num_1',
    e164: '+12025550100',
    provider: 'fake',
    status: 'active',
    capabilities: { voice: true, sms: true, mms: true, whatsapp: false },
    tenDlcStatus: 'pending',
    whatsappStatus: 'none',
    assignedUse: 'calls_and_messages',
    lastSyncedAt: null,
  };
  const setup = {
    checks: [{ id: 'ten_dlc', status: 'pending', detail: 'x' }],
  } as unknown as Setup;
  const smsTile = () => render(<CapabilityTiles setup={setup} numbers={[number]} />);

  it('marks SMS not ready when every text is held', () => {
    state.senders = HELD;
    smsTile();
    const sms = screen.getByText('SMS').closest('[data-ready]');
    expect(sms?.getAttribute('data-ready')).toBe('false');
  });

  it('keeps SMS ready while the answer is unknown', () => {
    smsTile();
    const sms = screen.getByText('SMS').closest('[data-ready]');
    expect(sms?.getAttribute('data-ready')).toBe('true');
  });
});
