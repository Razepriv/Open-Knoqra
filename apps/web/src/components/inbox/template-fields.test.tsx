// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api';
import {
  type ConversationDetail,
  type MessageTemplate,
  sendErrorCopy,
  type TemplatePreview,
} from '../../lib/inbox';
import { TemplateReply } from './composer-reply';
import { TemplateFillForm, TemplateSendSummary } from './template-fields';

/*
 * A WhatsApp template read from Meta with numbered blanks and a URL button blank: the composer asks
 * for each value (Meta's example as the placeholder, the link start beside a button's blank), checks
 * them, sends them with the template and shows the server's refusal.
 */

const state = vi.hoisted(() => ({
  templates: [] as unknown[],
  mutate: vi.fn(),
  preview: null as unknown,
  fetching: false,
  previewCalls: [] as unknown[][],
}));

vi.mock('../../lib/inbox', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/inbox')>()),
  useTemplates: () => ({
    data: { items: state.templates },
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useSendMessage: () => ({ mutate: state.mutate, isPending: false }),
  useTemplatePreview: (...args: unknown[]) => {
    state.previewCalls.push(args);
    return { data: args[3] ? (state.preview ?? undefined) : undefined, isFetching: state.fetching };
  },
}));

vi.mock('./composer-bridge', () => ({
  useComposerBridge: () => ({
    replyTo: null,
    setReplyTo: vi.fn(),
    dropped: null,
    setDropped: vi.fn(),
  }),
}));

const base: MessageTemplate = {
  id: 'mt_1',
  name: 'knoqra_button_check',
  channel: 'whatsapp',
  body: 'Hi {{1}}, the setup check you asked for on {{2}} is finished.',
  placeholders: [],
  approvalStatus: 'approved',
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  whatsappTemplateName: 'knoqra_button_check',
  whatsappLanguage: 'en_US',
  whatsappCategory: 'utility',
  whatsappStatus: 'APPROVED',
  whatsappRejectionReason: null,
  whatsappQuality: null,
  whatsappSyncedAt: null,
  needsFields: true,
  unsupportedFields: false,
  parts: null,
  draft: null,
  canEdit: false,
  onWhatsApp: false,
  sendFields: [
    {
      key: 'body.1',
      part: 'body',
      label: 'Blank 1 of the message',
      example: 'Maya',
      maxLength: 1024,
      linkPrefix: null,
    },
    {
      key: 'body.2',
      part: 'body',
      label: 'Blank 2 of the message',
      example: 'Monday',
      maxLength: 1024,
      linkPrefix: null,
    },
    {
      key: 'button.0',
      part: 'button',
      label: 'The link of the "Open the check" button',
      example: 'checks/abc123',
      maxLength: 1981,
      linkPrefix: 'https://knoqra.app/',
    },
  ],
};

const conversation = {
  id: 'cv_1',
  channel: 'whatsapp',
  contact: { displayName: 'Maya Okafor', company: null },
} as unknown as ConversationDetail;

beforeEach(() => {
  state.templates = [base];
  state.mutate.mockReset();
  state.fetching = false;
});

afterEach(cleanup);

function renderTemplateReply(onFailure = vi.fn()) {
  render(
    <TemplateReply conversation={conversation} onFailure={onFailure} onManageTemplates={vi.fn()} />,
  );
  fireEvent.click(screen.getByRole('radio'));
  return onFailure;
}

describe('TemplateReply with template blanks', () => {
  it('offers the template and asks for each blank, with Meta examples and the link start', () => {
    renderTemplateReply();
    const first = screen.getByLabelText('Blank 1 of the message') as HTMLInputElement;
    expect(first.placeholder).toBe('Maya');
    expect(first.maxLength).toBe(1024);
    expect(screen.getByLabelText('Blank 2 of the message')).toHaveProperty('placeholder', 'Monday');
    const link = screen.getByLabelText(
      'The link of the "Open the check" button',
    ) as HTMLInputElement;
    expect(link.placeholder).toBe('checks/abc123');
    expect(screen.getByText('Goes after https://knoqra.app/')).toBeTruthy();
  });

  it('shows what is missing and sends nothing', () => {
    renderTemplateReply();
    fireEvent.change(screen.getByLabelText('Blank 1 of the message'), {
      target: { value: 'Maya' },
    });
    fireEvent.click(screen.getByRole('button', { name: /send template/i }));
    expect(screen.getByText('Fill in blank 2 of the message.')).toBeTruthy();
    expect(screen.getByLabelText('Blank 2 of the message').getAttribute('aria-invalid')).toBe(
      'true',
    );
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('refuses a link value with a space before sending', () => {
    renderTemplateReply();
    fireEvent.change(screen.getByLabelText('Blank 1 of the message'), {
      target: { value: 'Maya' },
    });
    fireEvent.change(screen.getByLabelText('Blank 2 of the message'), {
      target: { value: 'Monday' },
    });
    fireEvent.change(screen.getByLabelText('The link of the "Open the check" button'), {
      target: { value: 'checks/a b' },
    });
    fireEvent.click(screen.getByRole('button', { name: /send template/i }));
    expect(
      screen.getByText(`The link of the "Open the check" button can't have spaces.`),
    ).toBeTruthy();
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('sends the values with the template, and shows the server refusal', () => {
    const onFailure = renderTemplateReply();
    fireEvent.change(screen.getByLabelText('Blank 1 of the message'), {
      target: { value: ' Maya ' },
    });
    fireEvent.change(screen.getByLabelText('Blank 2 of the message'), {
      target: { value: 'Monday' },
    });
    fireEvent.change(screen.getByLabelText('The link of the "Open the check" button'), {
      target: { value: 'checks/xyz789' },
    });
    fireEvent.click(screen.getByRole('button', { name: /send template/i }));
    expect(state.mutate).toHaveBeenCalledTimes(1);
    const [variables, options] = state.mutate.mock.calls[0] as [
      Record<string, unknown>,
      { onError: (error: unknown) => void },
    ];
    expect(variables).toMatchObject({
      templateId: 'mt_1',
      templateFields: { 'body.1': 'Maya', 'body.2': 'Monday', 'button.0': 'checks/xyz789' },
    });
    options.onError(
      new ApiError(
        422,
        "The link of the button can't change where the link goes.",
        'validation_error',
      ),
    );
    expect(onFailure).toHaveBeenLastCalledWith({
      message: "The link of the button can't change where the link goes.",
      stale: false,
    });
  });

  it('sends the price it showed with the template, and none when it showed none', () => {
    const fillAndSend = () => {
      fireEvent.change(screen.getByLabelText('Blank 1 of the message'), {
        target: { value: 'Maya' },
      });
      fireEvent.change(screen.getByLabelText('Blank 2 of the message'), {
        target: { value: 'Monday' },
      });
      fireEvent.change(screen.getByLabelText('The link of the "Open the check" button'), {
        target: { value: 'checks/xyz789' },
      });
      fireEvent.click(screen.getByRole('button', { name: /send template/i }));
      return state.mutate.mock.calls[0]?.[0] as Record<string, unknown>;
    };
    state.preview = { body: 'x', parts: null, priceMicros: 15_000, mayBeIncluded: false };
    renderTemplateReply();
    expect(fillAndSend()).toMatchObject({ templateId: 'mt_1', expectedPriceMicros: 15_000 });
    cleanup();
    state.mutate.mockReset();
    state.preview = null;
    renderTemplateReply();
    expect(fillAndSend()).not.toHaveProperty('expectedPriceMicros');
  });

  it('waits for the new price after the price changed, and never sends the old one', () => {
    state.preview = { body: 'x', parts: null, priceMicros: 15_000, mayBeIncluded: false };
    state.fetching = true; // the preview is being read again
    renderTemplateReply();
    fireEvent.change(screen.getByLabelText('Blank 1 of the message'), {
      target: { value: 'Maya' },
    });
    fireEvent.change(screen.getByLabelText('Blank 2 of the message'), {
      target: { value: 'Monday' },
    });
    fireEvent.change(screen.getByLabelText('The link of the "Open the check" button'), {
      target: { value: 'checks/xyz789' },
    });
    const send = screen.getByRole('button', { name: /send template/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it('says the price changed in the server words, so the new price can be checked', () => {
    expect(
      sendErrorCopy(new ApiError(409, 'The price changed. Check the new price.', 'price_changed')),
    ).toBe('The price changed. Check the new price.');
  });

  it('sends a named-placeholder template with no values, as before', () => {
    state.templates = [
      {
        ...base,
        id: 'mt_2',
        body: 'Hi {{first_name}}',
        needsFields: false,
        sendFields: [],
      },
    ];
    renderTemplateReply();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /send template/i }));
    const [variables] = state.mutate.mock.calls[0] as [Record<string, unknown>];
    expect(variables.templateId).toBe('mt_2');
    expect(variables).not.toHaveProperty('templateFields');
  });

  it("doesn't offer a template with a blank KNOQRA can't fill in", () => {
    state.templates = [{ ...base, unsupportedFields: true, sendFields: [] }];
    render(
      <TemplateReply conversation={conversation} onFailure={vi.fn()} onManageTemplates={vi.fn()} />,
    );
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('No approved WhatsApp templates yet.')).toBeTruthy();
  });
});

describe('TemplateFillForm (a template picked inside the WhatsApp window)', () => {
  it('asks for the values, sends them and closes; Cancel goes back', () => {
    const onSend = vi.fn();
    const onCancel = vi.fn();
    render(<TemplateFillForm template={base} onSend={onSend} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: /send template/i }));
    expect(screen.getByText('Fill in blank 1 of the message.')).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Blank 1 of the message'), {
      target: { value: 'Maya' },
    });
    fireEvent.change(screen.getByLabelText('Blank 2 of the message'), {
      target: { value: 'Monday' },
    });
    fireEvent.change(screen.getByLabelText('The link of the "Open the check" button'), {
      target: { value: 'checks/xyz789' },
    });
    fireEvent.click(screen.getByRole('button', { name: /send template/i }));
    expect(onSend).toHaveBeenCalledWith({
      'body.1': 'Maya',
      'body.2': 'Monday',
      'button.0': 'checks/xyz789',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe('TemplateSendSummary', () => {
  afterEach(cleanup);

  const preview = (over: Partial<TemplatePreview> = {}): TemplatePreview => ({
    body: 'Hi Maya, the setup check you asked for on Monday is finished.',
    parts: {
      header: { kind: 'text', text: 'Order 42' },
      footer: 'Reply STOP to opt out',
      buttons: [
        { type: 'url', text: 'Open the check', url: 'https://knoqra.app/checks/abc123' },
        { type: 'phone', text: 'Call us', phone: '+12025550100' },
        { type: 'quick_reply', text: 'Thanks' },
      ],
    },
    priceMicros: 50_000,
    mayBeIncluded: false,
    ...over,
  });

  it('shows where each button goes and what the message costs', () => {
    render(<TemplateSendSummary preview={preview()} />);
    expect(screen.getByText('Header: Order 42')).toBeTruthy();
    expect(screen.getByText('Footer: Reply STOP to opt out')).toBeTruthy();
    expect(
      screen.getByText('"Open the check" opens https://knoqra.app/checks/abc123'),
    ).toBeTruthy();
    expect(screen.getByText('"Call us" calls +12025550100')).toBeTruthy();
    expect(screen.getByText('"Thanks" sends a quick reply')).toBeTruthy();
    expect(screen.getByText('Costs $0.05 from your wallet.')).toBeTruthy();
  });

  it('shows a price below a cent as the server worked it out', () => {
    render(<TemplateSendSummary preview={preview({ priceMicros: 15_000 })} />);
    expect(screen.getByText('Costs $0.015 from your wallet.')).toBeTruthy();
  });

  it('names a media header and says when included texts may cover an SMS', () => {
    render(
      <TemplateSendSummary
        preview={preview({
          parts: { header: { kind: 'image' }, footer: null, buttons: [] },
          priceMicros: 10_000,
          mayBeIncluded: true,
        })}
      />,
    );
    expect(screen.getByText('An image at the top.')).toBeTruthy();
    expect(
      screen.getByText(
        'Costs $0.01 from your wallet, unless one of your included texts covers it.',
      ),
    ).toBeTruthy();
  });
});

describe('TemplateReply with the continue_chat starter', () => {
  it('sends it only once the agent says the person asked to carry on over WhatsApp', () => {
    state.templates = [
      {
        ...base,
        whatsappTemplateName: 'continue_chat',
        needsFields: false,
        sendFields: [],
      },
    ];
    renderTemplateReply();
    const sendButton = screen.getByRole('button', { name: 'Send template' }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/This person asked to carry on over WhatsApp/));
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    expect(state.mutate).toHaveBeenCalledTimes(1);
  });
});
