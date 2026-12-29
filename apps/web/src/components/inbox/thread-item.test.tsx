// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../../lib/inbox';
import { ThreadItemView } from './thread-item';

/*
 * A sent WhatsApp template shows what the recipient got around its text: the header above, the
 * footer and the buttons below (a link button with the link it opened, a call button's number).
 */

vi.mock('../../lib/inbox', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/inbox')>()),
  useDiscardUnsent: () => vi.fn(),
  useSendMessage: () => ({ mutate: vi.fn(), isPending: false }),
  useSetReaction: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock('./composer-bridge', () => ({
  useComposerBridge: () => ({
    replyTo: null,
    setReplyTo: vi.fn(),
    dropped: null,
    setDropped: vi.fn(),
  }),
}));

afterEach(cleanup);

const sent = (patch: Partial<Message> = {}): Message => ({
  id: 'mg_1',
  conversationId: 'cv_1',
  channel: 'whatsapp',
  direction: 'outbound',
  body: 'Hi Maya, the setup check you asked for on Monday is finished.',
  templateId: 'mt_1',
  templateName: 'knoqra_button_check',
  status: 'delivered',
  error: null,
  authorUserId: 'u_1',
  providerMessageId: 'telnyx_1',
  clientMessageId: null,
  occurredAt: '2026-12-09T10:00:00.000Z',
  statusUpdatedAt: '2026-12-09T10:00:05.000Z',
  attachments: [],
  reactions: [],
  replyTo: null,
  replyable: false,
  templateParts: null,
  ...patch,
});

describe('a sent template in the thread', () => {
  it('shows its header, footer and buttons around the text', () => {
    render(
      <ul>
        <ThreadItemView
          item={{
            kind: 'message',
            message: sent({
              templateParts: {
                header: { kind: 'text', text: 'Your setup check' },
                footer: 'Reply STOP to opt out',
                buttons: [
                  { type: 'url', text: 'Open results', url: 'https://knoqra.app/checks/abc123' },
                  { type: 'phone', text: 'Call us', phone: '+12025550100' },
                  { type: 'quick_reply', text: 'Looks good' },
                ],
              },
            }),
          }}
        />
      </ul>,
    );
    expect(screen.getByText('Your setup check')).toBeTruthy();
    expect(screen.getByText('Reply STOP to opt out')).toBeTruthy();
    const buttons = screen.getByRole('list', { name: 'Template buttons' });
    expect(buttons.textContent).toContain('Open results: https://knoqra.app/checks/abc123');
    expect(buttons.textContent).toContain('Call us: calls +12025550100');
    expect(buttons.textContent).toContain('Looks good');
  });

  it('names a media header, and adds nothing to a message without template parts', () => {
    const { unmount } = render(
      <ul>
        <ThreadItemView
          item={{
            kind: 'message',
            message: sent({
              templateParts: { header: { kind: 'image' }, footer: null, buttons: [] },
            }),
          }}
        />
      </ul>,
    );
    expect(screen.getByText('Image')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Template buttons' })).toBeNull();
    unmount();
    render(
      <ul>
        <ThreadItemView item={{ kind: 'message', message: sent() }} />
      </ul>,
    );
    expect(screen.queryByRole('list', { name: 'Template buttons' })).toBeNull();
    expect(screen.queryByText('Image')).toBeNull();
  });
});
