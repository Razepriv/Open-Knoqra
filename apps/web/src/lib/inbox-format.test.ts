import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import {
  type ComposerState,
  canMarkApproved,
  composerCopy,
  composerLink,
  formatBytes,
  formatDuration,
  isSendableTemplate,
  liveSenderErrorCopy,
  liveSenderStatus,
  quoteText,
  rejectionReasonText,
  senderSummary,
  showLiveSender,
  statusMeta,
  templateStatus,
  threadDayGroups,
  threadState,
  windowLabel,
  windowPercent,
} from './inbox-format';

const NOW = new Date('2026-11-12T12:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

describe('windowLabel', () => {
  it('counts hours and minutes while the window is open', () => {
    expect(windowLabel(at(23 * HOUR + 59 * MIN), NOW)).toBe('23 h 59 m left');
  });

  it('shows only minutes under one hour', () => {
    expect(windowLabel(at(45 * MIN), NOW)).toBe('45 m left');
  });

  it('names the weekday and 24 h time once the window has closed', () => {
    // 2026-11-10 is a Tuesday.
    expect(windowLabel('2026-11-10T14:10:00Z', NOW, 'UTC')).toBe('Closed Tue 14:10');
  });

  it('formats the closing time in the given zone', () => {
    expect(windowLabel('2026-11-10T14:10:00Z', NOW, 'America/Chicago')).toBe('Closed Tue 08:10');
  });

  it('treats the exact expiry moment as closed', () => {
    expect(windowLabel(NOW.toISOString(), NOW, 'UTC')).toBe('Closed Thu 12:00');
  });

  it('says there is no inbound message yet for null', () => {
    expect(windowLabel(null, NOW)).toBe('No inbound yet');
  });
});

describe('windowPercent', () => {
  it('is 100 for a full 24 h and 0 once closed', () => {
    expect(windowPercent(at(24 * HOUR), NOW)).toBe(100);
    expect(windowPercent(at(-HOUR), NOW)).toBe(0);
    expect(windowPercent(null, NOW)).toBe(0);
  });

  it('is the remaining share of 24 h, never above 100', () => {
    expect(windowPercent(at(12 * HOUR), NOW)).toBe(50);
    expect(windowPercent(at(30 * HOUR), NOW)).toBe(100);
  });
});

describe('statusMeta', () => {
  it.each([
    ['queued', 'SENDING…'],
    ['sent', 'SENT'],
    ['delivered', 'DELIVERED'],
    ['read', 'READ'],
    ['received', 'RECEIVED'],
  ] as const)('%s becomes %s', (status, expected) => {
    expect(statusMeta(status, null)).toBe(expected);
  });

  it('adds the error message to a failure', () => {
    expect(statusMeta('failed', { code: 'x', message: 'Number unreachable' })).toBe(
      'FAILED · Number unreachable',
    );
  });

  it('is plain FAILED when no error was recorded', () => {
    expect(statusMeta('failed', null)).toBe('FAILED');
  });
});

const composer = (
  mode: ComposerState['mode'],
  reason: ComposerState['reason'],
  windowExpiresAt: string | null = null,
): ComposerState => ({ mode, reason, windowExpiresAt });

describe('threadState', () => {
  it('shows the window for a free WhatsApp thread', () => {
    expect(threadState('whatsapp', composer('free', 'ok', at(23 * HOUR + 59 * MIN)), NOW)).toEqual({
      label: '23 h 59 m left',
      tone: 'ok',
    });
  });

  it('shows Ready for a free SMS thread', () => {
    expect(threadState('sms', composer('free', 'ok'), NOW)).toEqual({
      label: 'Ready',
      tone: 'ok',
    });
  });

  it('warns that a template is needed', () => {
    expect(threadState('whatsapp', composer('template_only', 'window_closed'), NOW)).toEqual({
      label: 'Template needed',
      tone: 'warn',
    });
  });

  it('warns that sending is paused', () => {
    expect(threadState('sms', composer('paused', 'registration_pending'), NOW)).toEqual({
      label: 'Sending paused',
      tone: 'warn',
    });
  });

  it.each([
    ['opted_out', 'Opted out'],
    ['do_not_contact', 'Do not contact'],
    ['revoked', 'Consent revoked'],
    ['consent_required', 'Needs consent'],
    ['sender_id', 'Receive only'],
  ] as const)('blocked for %s reads %s', (reason, label) => {
    expect(threadState('sms', composer('blocked', reason), NOW)).toEqual({ label, tone: 'bad' });
  });
});

describe('composerCopy', () => {
  it('explains a pending SMS registration', () => {
    expect(composerCopy('sms', composer('paused', 'registration_pending'))).toEqual({
      title: 'Texts to US phones are on hold',
      body: 'Texts to Canada and other countries send. Texts to US phones send once your US registration is approved. Check it under Channels.',
    });
  });

  it('says only texts to US phones wait on KNOQRA numbers, which have no US registration yet', () => {
    const receiveOnly = {
      title: 'Texts to US phones are on hold',
      body: 'Texts to Canada and other countries send. Texts to US phones need US registration, which KNOQRA numbers do not have yet. Replies still arrive.',
    };
    for (const reason of ['registration_pending', 'registration_rejected'] as const) {
      expect(composerCopy('sms', composer('paused', reason), 'edition_number')).toEqual(
        receiveOnly,
      );
    }
    // A workspace on its own provider, or yet to get a number, still registers.
    for (const line of ['own_provider', 'get_number'] as const) {
      expect(composerCopy('sms', composer('paused', 'registration_pending'), line).body).toContain(
        'Texts to Canada and other countries send.',
      );
    }
    // WhatsApp on a KNOQRA number still waits for Meta.
    expect(
      composerCopy('whatsapp', composer('paused', 'registration_pending'), 'edition_number').title,
    ).toBe('WhatsApp sending paused · approval');
  });

  it('says texts only arrive when the server holds back every text, whatever the line', () => {
    for (const line of ['own_provider', 'get_number', 'edition_number'] as const) {
      for (const reason of ['registration_pending', 'registration_rejected'] as const) {
        expect(composerCopy('sms', composer('paused', reason), line, true)).toEqual({
          title: "Texts can't be sent from this number yet",
          body: 'Texts people send you still arrive and are kept here. You can call them instead.',
        });
      }
    }
    // Live sending off keeps its own words, and WhatsApp is not about texts.
    expect(
      composerCopy('sms', composer('paused', 'live_disabled'), 'own_provider', true).title,
    ).toBe('Live sending is off');
    expect(
      composerCopy('whatsapp', composer('paused', 'registration_pending'), 'edition_number', true)
        .title,
    ).toBe('WhatsApp sending paused · approval');
  });

  it('explains a pending WhatsApp registration', () => {
    expect(composerCopy('whatsapp', composer('paused', 'registration_pending'))).toEqual({
      title: 'WhatsApp sending paused · approval',
      body: 'Inbound WhatsApp is received and kept. Sending starts when Meta approves your WhatsApp Business number.',
    });
  });

  it('points to Enable when the channel has no sender', () => {
    expect(composerCopy('sms', composer('paused', 'no_sender'))).toEqual({
      title: "SMS isn't enabled yet",
      body: 'Enable SMS under Channels to send. Inbound replies still arrive.',
    });
    expect(composerCopy('whatsapp', composer('paused', 'no_sender')).title).toBe(
      "WhatsApp isn't enabled yet",
    );
  });

  it('covers a rejected registration and live sending being off, naming no provider', () => {
    expect(composerCopy('sms', composer('paused', 'registration_rejected'))).toEqual({
      title: 'Registration rejected',
      body: 'The SMS registration was not approved. See Channels for what to fix.',
    });
    expect(composerCopy('sms', composer('paused', 'live_disabled'))).toEqual({
      title: 'Live sending is off',
      body: 'Connect your phone provider in Settings to send for real.',
    });
  });

  it('covers a closed WhatsApp window', () => {
    expect(composerCopy('whatsapp', composer('template_only', 'window_closed'))).toEqual({
      title: 'Window closed · templates only',
      body: "WhatsApp allows only approved templates more than 24 hours after the contact's last message.",
    });
  });

  it('covers every blocked reason', () => {
    expect(composerCopy('sms', composer('blocked', 'opted_out'))).toEqual({
      title: 'Opted out · messages blocked',
      body: 'They replied STOP. Messages stay blocked until they reply START.',
    });
    expect(composerCopy('sms', composer('blocked', 'do_not_contact'))).toEqual({
      title: 'Do not contact · messages blocked',
      body: 'Do not contact. Policy, not a task.',
    });
    expect(composerCopy('sms', composer('blocked', 'revoked'))).toEqual({
      title: 'Consent revoked · messages blocked',
      body: 'Record new consent on the contact before messaging.',
    });
    expect(composerCopy('whatsapp', composer('blocked', 'consent_required'))).toEqual({
      title: 'Needs consent before messaging',
      body: 'Record that this contact agreed to receive WhatsApp before you send.',
    });
    expect(composerCopy('sms', composer('blocked', 'consent_required')).body).toBe(
      'Record that this contact agreed to receive SMS before you send.',
    );
    expect(composerCopy('sms', composer('blocked', 'sender_id'))).toEqual({
      title: 'Receive only · short code or sender ID',
      body: "KNOQRA can't text short codes or sender IDs. Messages from this sender still arrive here.",
    });
  });

  it('has no copy for a free composer', () => {
    expect(composerCopy('sms', composer('free', 'ok'))).toEqual({ title: '', body: '' });
  });
});

describe('threadDayGroups', () => {
  const item = (occurredAt: string) => ({ occurredAt });

  it('labels an older day like the design, MON 9 NOV, whatever the browser locale', () => {
    // 2026-11-09 is a Monday.
    const groups = threadDayGroups([item('2026-11-09T10:00:00Z')], NOW, 'UTC');
    expect(groups.map((g) => g.label)).toEqual(['MON 9 NOV']);
  });

  it('keeps TODAY and YESTERDAY, and groups items oldest first by day', () => {
    const groups = threadDayGroups(
      [
        item('2026-11-09T10:00:00Z'),
        item('2026-11-11T09:00:00Z'),
        item('2026-11-12T08:00:00Z'),
        item('2026-11-12T09:30:00Z'),
      ],
      NOW,
      'UTC',
    );
    expect(groups.map((g) => [g.label, g.events.length])).toEqual([
      ['MON 9 NOV', 1],
      ['YESTERDAY', 1],
      ['TODAY', 2],
    ]);
  });
});

describe('composerLink', () => {
  it('links live_disabled to Settings › Connectors, where the provider is connected', () => {
    expect(composerLink(composer('paused', 'live_disabled'))).toEqual({
      label: 'Connect your phone provider',
      to: '/settings',
      hash: 'connectors',
    });
    expect(composerLink(composer('paused', 'live_disabled'), 'own_provider')?.hash).toBe(
      'connectors',
    );
  });

  it('sends a workspace without a number to get one, never to connect a provider', () => {
    expect(composerLink(composer('paused', 'live_disabled'), 'get_number')).toEqual({
      label: 'Get a KNOQRA number',
      to: '/numbers',
      hash: 'get-a-number',
    });
    expect(composerLink(composer('paused', 'live_disabled'), 'edition_number')).toBeNull();
    for (const line of ['get_number', 'edition_number'] as const) {
      const copy = composerCopy('sms', composer('paused', 'live_disabled'), line);
      expect(copy.title).toBe('Live sending is off');
      expect(copy.body).not.toMatch(/provider|Settings/);
    }
    expect(composerCopy('sms', composer('paused', 'live_disabled'), 'get_number').body).toBe(
      'Get a KNOQRA number to send for real. Replies still arrive.',
    );
  });

  it('has no link for other states', () => {
    expect(composerLink(composer('paused', 'registration_pending'))).toBeNull();
    expect(composerLink(composer('free', 'ok'))).toBeNull();
    expect(composerLink(composer('blocked', 'opted_out'))).toBeNull();
  });
});

describe('senderSummary', () => {
  const sender = (
    provider: 'fake' | 'telnyx',
    liveEnabled: boolean,
    registrationStatus: 'not_started' | 'pending' | 'approved' | 'rejected' = 'approved',
  ) => ({
    id: 'cc_1',
    channel: 'sms' as const,
    provider,
    address: provider === 'fake' ? 'sandbox:abc' : '+12025550150',
    registrationStatus,
    sandbox: provider === 'fake',
    liveEnabled,
  });

  it('names the sandbox and says nothing leaves KNOQRA', () => {
    expect(senderSummary(sender('fake', true))).toEqual({
      title: 'Sandbox sender',
      note: 'Messages stay inside KNOQRA. Nothing reaches a real phone.',
    });
  });

  it('marks a live Telnyx sender', () => {
    expect(senderSummary(sender('telnyx', true))).toEqual({
      title: '+12025550150',
      note: 'Live',
    });
  });

  it('says when a Telnyx sender is not live yet', () => {
    expect(senderSummary(sender('telnyx', false))).toEqual({
      title: '+12025550150',
      note: 'Live sending off',
    });
    expect(senderSummary(sender('telnyx', false, 'pending')).note).toBe('Live sending off');
  });

  it('says Live only once the registration is approved', () => {
    expect(senderSummary(sender('telnyx', true, 'pending')).note).toBe('Registration pending');
    expect(senderSummary(sender('telnyx', true, 'not_started')).note).toBe(
      'Registration not started',
    );
    expect(senderSummary(sender('telnyx', true, 'rejected')).note).toBe('Registration rejected');
  });
});

describe('showLiveSender', () => {
  const live = { role: 'owner', hasConnection: true, liveAvailable: true };

  it('shows for an owner or admin with a Telnyx connection on a Telnyx deployment', () => {
    expect(showLiveSender(live)).toBe(true);
    expect(showLiveSender({ ...live, role: 'admin' })).toBe(true);
  });

  it('hides off a Telnyx deployment, without a connection, or for a member', () => {
    expect(showLiveSender({ ...live, liveAvailable: false })).toBe(false);
    expect(showLiveSender({ ...live, hasConnection: false })).toBe(false);
    expect(showLiveSender({ ...live, role: 'member' })).toBe(false);
    expect(showLiveSender({ ...live, role: undefined })).toBe(false);
  });
});

describe('canMarkApproved', () => {
  const template = (over: Record<string, unknown>) => ({
    id: 'mt_1',
    name: 'Welcome',
    channel: 'whatsapp' as const,
    body: 'Hi',
    placeholders: [],
    approvalStatus: 'pending' as const,
    archivedAt: null,
    createdAt: NOW.toISOString(),
    whatsappTemplateName: 'welcome',
    whatsappLanguage: 'en_US',
    whatsappCategory: null,
    whatsappStatus: null,
    whatsappRejectionReason: null,
    whatsappQuality: null,
    whatsappSyncedAt: null,
    needsFields: false,
    sendFields: [],
    unsupportedFields: false,
    parts: null,
    draft: null,
    canEdit: false,
    onWhatsApp: false,
    ...over,
  });

  it('is true for a pending WhatsApp template with its Meta fields', () => {
    expect(canMarkApproved(template({}))).toBe(true);
  });

  it('is false when approved, SMS, or missing a Meta field', () => {
    expect(canMarkApproved(template({ approvalStatus: 'approved' }))).toBe(false);
    expect(canMarkApproved(template({ channel: 'sms' }))).toBe(false);
    expect(canMarkApproved(template({ whatsappLanguage: null }))).toBe(false);
  });

  it("is false under a live WhatsApp sender, or once Meta's status was read", () => {
    expect(canMarkApproved(template({}), true)).toBe(false);
    expect(canMarkApproved(template({ whatsappStatus: 'PENDING' }))).toBe(false);
  });

  it("names Meta's states and reasons in plain words", () => {
    expect(templateStatus(template({ approvalStatus: 'approved' }))).toEqual({
      tone: 'ok',
      label: 'Approved',
    });
    expect(templateStatus(template({ whatsappStatus: 'PENDING' })).label).toBe('In review at Meta');
    expect(templateStatus(template({}))).toEqual({ tone: 'warn', label: 'Pending' });
    expect(templateStatus(template({ approvalStatus: 'paused' })).label).toBe('Paused by Meta');
    expect(templateStatus(template({ approvalStatus: 'disabled' }))).toEqual({
      tone: 'bad',
      label: 'Turned off by Meta',
    });
    expect(templateStatus(template({ whatsappStatus: 'NOT_FOUND' })).label).toBe(
      'Not in your WhatsApp account',
    );
    expect(rejectionReasonText('INVALID_FORMAT')).toBe('Invalid format');
    expect(rejectionReasonText('NONE')).toBeNull();
    expect(rejectionReasonText(null)).toBeNull();
  });

  it('offers approved templates, blanks to fill in included, but none KNOQRA cannot fill', () => {
    expect(isSendableTemplate(template({ approvalStatus: 'approved' }))).toBe(true);
    expect(isSendableTemplate(template({ approvalStatus: 'approved', needsFields: true }))).toBe(
      true,
    );
    expect(
      isSendableTemplate(
        template({ approvalStatus: 'approved', needsFields: true, unsupportedFields: true }),
      ),
    ).toBe(false);
    expect(isSendableTemplate(template({ approvalStatus: 'paused' }))).toBe(false);
  });
});

describe('liveSenderErrorCopy', () => {
  it('uses our wording per status', () => {
    expect(liveSenderErrorCopy(new ApiError(422, 'x', 'validation_error'))).toBe(
      'Connect your phone provider in Settings first.',
    );
    expect(liveSenderErrorCopy(new ApiError(409, 'x'))).toBe(
      "This number can't be used as a sender.",
    );
    expect(liveSenderErrorCopy(new ApiError(502, 'x'))).toBe(
      'Your phone provider could not be reached. Try again in a moment.',
    );
    expect(liveSenderErrorCopy(new ApiError(403, 'x'))).toBe(
      'Only owners and admins can change senders.',
    );
    expect(liveSenderErrorCopy(new ApiError(400, 'x'))).toBe(
      'Add a caller ID to your phone connection in Settings first.',
    );
    expect(liveSenderErrorCopy(new Error('boom'))).toBe(
      'Something went wrong. Try again in a moment.',
    );
  });

  it('tells the 422 refusals apart by code', () => {
    expect(liveSenderErrorCopy(new ApiError(422, 'x', 'number_not_owned'))).toBe(
      "This number isn't in your connected account.",
    );
    expect(liveSenderErrorCopy(new ApiError(422, 'x', 'provider_auth'))).toBe(
      'The saved API key was not accepted. Check it in Settings.',
    );
    expect(liveSenderErrorCopy(new ApiError(422, 'x', 'not_configured'))).toBe(
      "Live sending isn't available on this deployment.",
    );
    expect(liveSenderErrorCopy(new ApiError(422, 'x', 'number_not_synced'))).toBe(
      'Sync your numbers in Numbers, then try again with an active number.',
    );
  });

  it('asks for a retry when the Telnyx connection changed while saving', () => {
    expect(liveSenderErrorCopy(new ApiError(409, 'x', 'credential_changed'))).toBe(
      'Your phone connection changed. Try again.',
    );
  });
});

describe('liveSenderStatus', () => {
  it('never lets anyone set a status: both channels follow the phone provider', () => {
    expect(liveSenderStatus('sms').settable).toBe(false);
    expect(liveSenderStatus('whatsapp')).toEqual({
      settable: false,
      note: 'Approval comes from your phone provider, checked automatically.',
    });
  });
});

describe('formatBytes, formatDuration and quoteText', () => {
  it('formats sizes, lengths and quotes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(340 * 1024)).toBe('340 KB');
    expect(formatBytes(1.25 * 1024 * 1024)).toBe('1.3 MB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2 MB');
    expect(formatDuration(7.4)).toBe('0:07');
    expect(formatDuration(750)).toBe('12:30');
    expect(formatDuration(Number.NaN)).toBe('0:00');
    expect(quoteText({ body: ' Hi ', attachmentKind: null })).toBe('Hi');
    expect(quoteText({ body: '', attachmentKind: 'voice' })).toBe('Voice message');
  });
});
