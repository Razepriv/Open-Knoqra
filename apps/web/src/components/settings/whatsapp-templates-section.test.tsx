// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '../../lib/api';
import { ApiError } from '../../lib/api';
import type { MessageTemplate, WhatsAppTemplateCheck } from '../../lib/inbox';
import { nextBlank, TemplateBuilder, typedBlanks } from './template-builder';
import { WhatsAppTemplatesSection } from './whatsapp-templates-section';

/*
 * The WhatsApp template builder in Settings: owners and admins write a template, the server's
 * check shows the preview and what stops it, and it goes to Meta (or saves in the sandbox).
 */

const state = vi.hoisted(() => ({
  templates: [] as unknown[],
  channels: { whatsapp: { address: '+12025550100', sandbox: false } } as unknown,
  check: undefined as unknown,
  checkFetching: false,
  checkCalls: [] as unknown[][],
  submit: vi.fn(),
  edit: vi.fn(),
  remove: vi.fn(),
  addStarters: vi.fn(),
}));

vi.mock('../../lib/inbox', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/inbox')>()),
  useTemplates: () => ({
    data: { items: state.templates },
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useChannels: () => ({ data: state.channels }),
  useSyncTemplates: () => ({ mutate: vi.fn(), isPending: false, isError: false, data: undefined }),
  useArchiveTemplate: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteTemplateAtMeta: () => ({ mutate: state.remove, isPending: false }),
  useTemplateCheck: (...args: unknown[]) => {
    state.checkCalls.push(args);
    return { data: state.check, isFetching: state.checkFetching, isError: false };
  },
  useSubmitTemplate: () => ({ mutateAsync: state.submit, isPending: false }),
  useEditTemplate: () => ({ mutateAsync: state.edit, isPending: false }),
  useAddStarters: () => ({ mutateAsync: state.addStarters, isPending: false }),
}));

const me = (role: string) =>
  ({ organization: { id: 'org_1', name: 'Acme Workspace', role } }) as unknown as Me;

const clean: WhatsAppTemplateCheck = {
  problems: [],
  warnings: [],
  metaName: 'follow_up',
  body: 'Hi Sam, thanks for talking with us on Monday.',
  parts: {
    header: null,
    footer: null,
    buttons: [{ type: 'url', text: 'See details', url: 'https://acme.example/visits/v-42' }],
  },
  editsLeft: null,
  writesLeft: 20,
};

const approved = {
  id: 'mt_1',
  name: 'Follow up',
  channel: 'whatsapp',
  body: 'Hi {{first_name}}, thanks for talking with us on {{2}}.',
  placeholders: [],
  approvalStatus: 'approved',
  archivedAt: null,
  createdAt: '2026-12-09T10:00:00.000Z',
  whatsappTemplateName: 'follow_up',
  whatsappLanguage: 'en',
  whatsappCategory: 'utility',
  whatsappStatus: 'APPROVED',
  whatsappRejectionReason: null,
  whatsappQuality: 'RED',
  whatsappSyncedAt: null,
  needsFields: true,
  sendFields: [],
  unsupportedFields: false,
  parts: null,
  draft: {
    name: 'Follow up',
    category: 'utility',
    language: 'en',
    header: null,
    body: 'Hi {{first_name}}, thanks for talking with us on {{2}}.',
    examples: { '2': 'Monday' },
    footer: null,
    buttons: [],
  },
  canEdit: true,
  onWhatsApp: true,
} as unknown as MessageTemplate;

beforeEach(() => {
  state.templates = [];
  state.channels = {
    whatsapp: { address: '+12025550100', sandbox: false, displayName: 'Acme Dental' },
  };
  state.check = undefined;
  state.addStarters.mockReset();
  vi.stubGlobal('localStorage', memoryStorage());
  state.checkFetching = false;
  state.checkCalls = [];
  state.submit.mockReset();
  state.edit.mockReset();
  state.remove.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** jsdom here has no localStorage: a small one in memory. */
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
  };
}

describe('typedBlanks and nextBlank', () => {
  it('finds the numbered blanks and the next free number', () => {
    expect(typedBlanks('Hi {{first_name}}, on {{2}} and {{ 1 }} and {{2}}.')).toEqual(['2', '1']);
    expect(nextBlank('on {{1}} and {{3}}')).toBe(2);
    expect(nextBlank('no blanks')).toBe(1);
  });
});

describe('TemplateBuilder', () => {
  it('adds blanks at the cursor and asks for an example for each typed one', () => {
    render(<TemplateBuilder template={null} live onDone={vi.fn()} onCancel={vi.fn()} />);
    const body = screen.getByLabelText(/^Message/) as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: 'Hi , see you on .' } });
    body.setSelectionRange(3, 3);
    fireEvent.click(screen.getByRole('button', { name: 'First name' }));
    expect(body.value).toBe('Hi {{first_name}}, see you on .');
    body.setSelectionRange(30, 30);
    fireEvent.click(screen.getByRole('button', { name: 'Blank you type when sending' }));
    expect(body.value).toBe('Hi {{first_name}}, see you on {{1}}.');
    expect(screen.getByLabelText('Example for {{1}}')).toBeTruthy();
  });

  it("shows the server's preview and holds the submission while something stops it", () => {
    state.check = {
      ...clean,
      problems: [{ field: 'body', message: "The message can't end with a blank." }],
      warnings: [
        {
          field: 'category',
          message: "WhatsApp doesn't deliver marketing templates to US phone numbers.",
        },
      ],
    };
    render(<TemplateBuilder template={null} live onDone={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Message/), { target: { value: 'Hi {{1}}' } });
    expect(screen.getByText("The message can't end with a blank.")).toBeTruthy();
    expect(
      screen.getByText("WhatsApp doesn't deliver marketing templates to US phone numbers."),
    ).toBeTruthy();
    expect(screen.getByText('Hi Sam, thanks for talking with us on Monday.')).toBeTruthy();
    expect(screen.getByText('https://acme.example/visits/v-42')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Send to Meta for review' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('sends a clean template to Meta with only the examples its blanks use', async () => {
    state.check = clean;
    state.submit.mockResolvedValue({ name: 'Follow up' });
    const onDone = vi.fn();
    render(<TemplateBuilder template={null} live onDone={onDone} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Follow up' } });
    fireEvent.change(screen.getByLabelText(/^Message/), {
      target: { value: 'Hi there, thanks for talking with us on {{1}}.' },
    });
    fireEvent.change(screen.getByLabelText('Example for {{1}}'), { target: { value: 'Monday' } });
    fireEvent.change(screen.getByLabelText(/^Message/), {
      target: { value: 'Hi there, thanks for talking with us today.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send to Meta for review' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(state.submit).toHaveBeenCalledWith({
      name: 'Follow up',
      category: 'utility',
      language: 'en',
      header: null,
      body: 'Hi there, thanks for talking with us today.',
      examples: {},
      footer: null,
      buttons: [],
    });
    expect(onDone.mock.calls[0]?.[0]).toMatch(/^Sent Follow up to Meta/);
  });

  it("says WhatsApp's reason when it refuses", async () => {
    state.check = clean;
    state.submit.mockRejectedValue(
      new ApiError(422, 'WhatsApp refused this template: Body text contains an invalid parameter.'),
    );
    render(<TemplateBuilder template={null} live onDone={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/^Message/), { target: { value: 'Hi there today.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send to Meta for review' }));
    expect(
      await screen.findByText(
        'WhatsApp refused this template: Body text contains an invalid parameter.',
      ),
    ).toBeTruthy();
  });

  it('changes a template in place: the category and language stay', async () => {
    state.check = { ...clean, editsLeft: 10 };
    state.edit.mockResolvedValue({ name: 'Follow up' });
    render(<TemplateBuilder template={approved} live onDone={vi.fn()} onCancel={vi.fn()} />);
    expect((screen.getByLabelText(/^Message/) as HTMLTextAreaElement).value).toBe(
      'Hi {{first_name}}, thanks for talking with us on {{2}}.',
    );
    expect((screen.getByLabelText('Language') as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText(/Changes Meta still allows now: 10/)).toBeTruthy();
    expect(state.checkCalls.at(-1)?.[1]).toBe('mt_1');
    fireEvent.click(screen.getByRole('button', { name: 'Send the change to Meta' }));
    await waitFor(() => expect(state.edit).toHaveBeenCalled());
    expect(state.edit.mock.calls[0]?.[0]).toMatchObject({ id: 'mt_1' });
  });

  it('saves at once in the sandbox', () => {
    render(<TemplateBuilder template={null} live={false} onDone={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Save template' })).toBeTruthy();
  });
});

describe('WhatsAppTemplatesSection', () => {
  it('lists the templates with their quality, and lets an owner change or delete one', () => {
    state.templates = [approved];
    render(<WhatsAppTemplatesSection me={me('owner')} />);
    expect(screen.getByText('Follow up')).toBeTruthy();
    expect(screen.getByText(/Meta rates this template low quality/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Follow up from WhatsApp' }));
    expect(screen.getByText(/Meta keeps its name for 30 days/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete it' }));
    expect(state.remove).toHaveBeenCalledWith('mt_1', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Change Follow up' }));
    expect(screen.getByRole('dialog', { name: 'Change Follow up' })).toBeTruthy();
  });

  it('shows members the list without the builder', () => {
    state.templates = [approved];
    render(<WhatsAppTemplatesSection me={me('member')} />);
    expect(screen.getByText('Follow up')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /New template/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change Follow up' })).toBeNull();
  });

  it('asks for a WhatsApp number before templates can be written', () => {
    state.channels = { whatsapp: { address: null, sandbox: false } };
    render(<WhatsAppTemplatesSection me={me('owner')} />);
    expect(screen.getByText(/Connect a WhatsApp number first/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /New template/ })).toBeNull();
  });
});

describe('starter templates', () => {
  it('offers the missing ones with the business name in, and adds the picked ones in one click', async () => {
    state.templates = [approved];
    state.addStarters.mockResolvedValue({
      results: [
        { key: 'missed_call', name: 'Missed call', outcome: 'added', message: null },
        {
          key: 'hello',
          name: 'Hello',
          outcome: 'skipped',
          message: 'You already have a template called Hello or hello, so it was left as it is.',
        },
        { key: 'continue_chat', name: 'Continue chat', outcome: 'added', message: null },
      ],
    });
    render(<WhatsAppTemplatesSection me={me('admin')} />);
    const offer = screen.getByRole('region', { name: 'Starter templates' });
    expect(offer).toBeTruthy();
    // follow_up is already there, so three are offered, all ticked.
    expect((screen.getByLabelText(/^Missed call/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/^Hello/) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText(/^Follow up/)).toBeNull();
    expect(
      screen.getByText(
        /^Hi, this is Acme Dental\. We saw a missed call from you on \[when the call came in\]/,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/WhatsApp doesn't deliver it to US numbers/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add these 3' }));
    await waitFor(() => expect(state.addStarters).toHaveBeenCalled());
    expect(state.addStarters).toHaveBeenCalledWith({
      keys: ['missed_call', 'hello', 'continue_chat'],
      business: 'Acme Dental',
      website: null,
    });
    expect(await screen.findByText('Missed call: sent to Meta for review.')).toBeTruthy();
    expect(screen.getByText(/Hello: skipped\. You already have a template/)).toBeTruthy();
  });

  it("asks for the website when follow_up is picked, and won't add a broken one", () => {
    render(<WhatsAppTemplatesSection me={me('owner')} />);
    fireEvent.click(screen.getByLabelText(/^Follow up/));
    const site = screen.getByLabelText(/^Your website/);
    fireEvent.change(site, { target: { value: 'http://acme.example' } });
    expect(screen.getByText('Use the https address of your website.')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Add these 4' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(site, { target: { value: 'acme.example' } });
    expect(
      (screen.getByRole('button', { name: 'Add these 4' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('leaves the call button one out in the sandbox', () => {
    state.channels = { whatsapp: { address: 'sandbox:abc', sandbox: true, displayName: null } };
    render(<WhatsAppTemplatesSection me={me('owner')} />);
    const missed = screen.getByLabelText(/^Missed call/) as HTMLInputElement;
    expect(missed.disabled).toBe(true);
    expect(missed.checked).toBe(false);
    expect((screen.getByLabelText(/^Business name/) as HTMLInputElement).value).toBe(
      'Acme Workspace',
    );
  });

  it('hides the offer after Not now, and never shows it to members', () => {
    render(<WhatsAppTemplatesSection me={me('owner')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('region', { name: 'Starter templates' })).toBeNull();
    cleanup();
    render(<WhatsAppTemplatesSection me={me('owner')} />);
    expect(screen.queryByRole('region', { name: 'Starter templates' })).toBeNull();
    cleanup();
    vi.stubGlobal('localStorage', memoryStorage());
    render(<WhatsAppTemplatesSection me={me('member')} />);
    expect(screen.queryByRole('region', { name: 'Starter templates' })).toBeNull();
  });
});
