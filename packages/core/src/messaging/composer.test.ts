import { describe, expect, it } from 'vitest';
import type { PermissionStatus } from '../consent';
import {
  type ComposerState,
  composerState,
  needsUsTextingRegistration,
  senderHold,
  WHATSAPP_WINDOW_MS,
} from './composer';
import { REGISTRATION_STATUSES } from './status';

const now = new Date('2026-01-10T12:00:00.000Z');
const live = { registrationStatus: 'approved', liveEnabled: true } as const;
const inbound = (ms: number) => new Date(now.getTime() - ms);

type Input = Parameters<typeof composerState>[0];
const base: Input = {
  channel: 'sms',
  consent: 'granted',
  sender: live,
  lastInboundAt: null,
  now,
};

describe('composerState precedence', () => {
  const cases: [string, Partial<Input>, Pick<ComposerState, 'mode' | 'reason'>][] = [
    ['revoked consent', { consent: 'revoked' }, { mode: 'blocked', reason: 'revoked' }],
    ['opted out', { consent: 'opted_out' }, { mode: 'blocked', reason: 'opted_out' }],
    [
      'do not contact',
      { consent: 'do_not_contact' },
      { mode: 'blocked', reason: 'do_not_contact' },
    ],
    ['unknown consent', { consent: undefined }, { mode: 'blocked', reason: 'consent_required' }],
    [
      'opted out beats paused sender',
      { consent: 'opted_out', sender: null },
      { mode: 'blocked', reason: 'opted_out' },
    ],
    ['no sender', { sender: null }, { mode: 'paused', reason: 'no_sender' }],
    [
      'not started',
      { sender: { registrationStatus: 'not_started', liveEnabled: true } },
      { mode: 'paused', reason: 'registration_pending' },
    ],
    [
      'pending',
      { sender: { registrationStatus: 'pending', liveEnabled: true } },
      { mode: 'paused', reason: 'registration_pending' },
    ],
    [
      'rejected',
      { sender: { registrationStatus: 'rejected', liveEnabled: true } },
      { mode: 'paused', reason: 'registration_rejected' },
    ],
    [
      'live disabled',
      { sender: { registrationStatus: 'approved', liveEnabled: false } },
      { mode: 'paused', reason: 'live_disabled' },
    ],
    [
      'pending beats live disabled',
      { sender: { registrationStatus: 'pending', liveEnabled: false } },
      { mode: 'paused', reason: 'registration_pending' },
    ],
    [
      'whatsapp without inbound',
      { channel: 'whatsapp' },
      { mode: 'template_only', reason: 'window_closed' },
    ],
    [
      'whatsapp inside window',
      { channel: 'whatsapp', lastInboundAt: inbound(1000) },
      { mode: 'free', reason: 'ok' },
    ],
    ['sms ok', {}, { mode: 'free', reason: 'ok' }],
    [
      'a short code or sender ID, even with consent and a live sender',
      { receiveOnly: true },
      { mode: 'blocked', reason: 'sender_id' },
    ],
    [
      'a sender ID beats an opt-out',
      { receiveOnly: true, consent: 'opted_out' },
      { mode: 'blocked', reason: 'sender_id' },
    ],
  ];
  it.each(cases)('%s', (_name, patch, expected) => {
    expect(composerState({ ...base, ...patch })).toMatchObject(expected);
  });
});

describe('composerState WhatsApp window', () => {
  const wa: Input = { ...base, channel: 'whatsapp' };
  it('is free at +23h59m59s', () => {
    const last = inbound(WHATSAPP_WINDOW_MS - 1000);
    const s = composerState({ ...wa, lastInboundAt: last });
    expect(s.mode).toBe('free');
    expect(s.windowExpiresAt).toEqual(new Date(last.getTime() + WHATSAPP_WINDOW_MS));
  });
  it('is template_only at exactly +24h', () => {
    const s = composerState({ ...wa, lastInboundAt: inbound(WHATSAPP_WINDOW_MS) });
    expect(s).toMatchObject({ mode: 'template_only', reason: 'window_closed' });
  });
  it('has a null expiry without an inbound', () => {
    expect(composerState(wa).windowExpiresAt).toBeNull();
  });
  it('sets windowExpiresAt even when blocked or paused', () => {
    const last = inbound(1000);
    const expiry = new Date(last.getTime() + WHATSAPP_WINDOW_MS);
    const blocked = composerState({
      ...wa,
      consent: 'opted_out' as PermissionStatus,
      lastInboundAt: last,
    });
    expect(blocked.mode).toBe('blocked');
    expect(blocked.windowExpiresAt).toEqual(expiry);
    const paused = composerState({ ...wa, sender: null, lastInboundAt: last });
    expect(paused.windowExpiresAt).toEqual(expiry);
  });
  it('never gives template_only or an expiry for SMS', () => {
    const s = composerState({ ...base, lastInboundAt: inbound(WHATSAPP_WINDOW_MS * 5) });
    expect(s).toEqual({ mode: 'free', reason: 'ok', windowExpiresAt: null });
  });
});

describe('composerState and US texting registration', () => {
  const notStarted = { registrationStatus: 'not_started', liveEnabled: true } as const;
  const US = '+12025550123';
  const UK = '+442079460958';
  const CANADA = '+14165550123';

  it('pauses an SMS to a US number until the registration is approved', () => {
    expect(composerState({ ...base, sender: notStarted, recipientE164: US })).toMatchObject({
      mode: 'paused',
      reason: 'registration_pending',
    });
    expect(
      composerState({
        ...base,
        sender: { registrationStatus: 'rejected', liveEnabled: true },
        recipientE164: US,
      }),
    ).toMatchObject({ mode: 'paused', reason: 'registration_rejected' });
  });

  it('lets an SMS to a number outside the US go with any registration state', () => {
    for (const registrationStatus of ['not_started', 'pending', 'rejected'] as const) {
      expect(
        composerState({
          ...base,
          sender: { registrationStatus, liveEnabled: true },
          recipientE164: UK,
        }),
      ).toMatchObject({ mode: 'free', reason: 'ok' });
    }
  });

  it('does not treat Canada as the US', () => {
    expect(composerState({ ...base, sender: notStarted, recipientE164: CANADA })).toMatchObject({
      mode: 'free',
      reason: 'ok',
    });
  });

  it('still needs a live sender, consent and no opt-out outside the US', () => {
    expect(
      composerState({
        ...base,
        sender: { registrationStatus: 'not_started', liveEnabled: false },
        recipientE164: UK,
      }),
    ).toMatchObject({ mode: 'paused', reason: 'live_disabled' });
    expect(composerState({ ...base, sender: null, recipientE164: UK })).toMatchObject({
      mode: 'paused',
      reason: 'no_sender',
    });
    expect(
      composerState({ ...base, sender: notStarted, consent: 'opted_out', recipientE164: UK }),
    ).toMatchObject({ mode: 'blocked', reason: 'opted_out' });
    expect(
      composerState({ ...base, sender: notStarted, consent: undefined, recipientE164: UK }),
    ).toMatchObject({ mode: 'blocked', reason: 'consent_required' });
  });

  it('keeps WhatsApp on its own approval whatever the country', () => {
    expect(
      composerState({
        ...base,
        channel: 'whatsapp',
        sender: notStarted,
        lastInboundAt: inbound(1000),
        recipientE164: UK,
      }),
    ).toMatchObject({ mode: 'paused', reason: 'registration_pending' });
  });

  it('holds back every SMS when the registration is not US-only (a shared provider account)', () => {
    expect(
      composerState({ ...base, sender: notStarted, recipientE164: UK, usRegistrationOnly: false }),
    ).toMatchObject({ mode: 'paused', reason: 'registration_pending' });
    expect(
      composerState({ ...base, sender: live, recipientE164: UK, usRegistrationOnly: false }),
    ).toMatchObject({ mode: 'free', reason: 'ok' });
  });

  it('applies the registration when the recipient is unknown', () => {
    expect(composerState({ ...base, sender: notStarted })).toMatchObject({
      mode: 'paused',
      reason: 'registration_pending',
    });
    expect(composerState({ ...base, sender: notStarted, recipientE164: null })).toMatchObject({
      mode: 'paused',
    });
  });

  it.each([
    [US, true],
    ['+18005550123', true],
    // A +1 number nobody can place is held to the US rules.
    ['+1202555012', true],
    [CANADA, false],
    ['+18765550123', false],
    [UK, false],
    ['+919876543210', false],
    [null, true],
    ['', true],
  ])('needsUsTextingRegistration(%j) is %s', (e164, expected) => {
    expect(needsUsTextingRegistration(e164)).toBe(expected);
  });
});

describe('senderHold', () => {
  const US = '+12025550123';
  const CANADA = '+14165550123';
  const UK = '+442079460958';
  // A number nobody can place, and none at all: both are held to the US rules.
  const recipients = [US, CANADA, UK, '+1555', null];

  it('names what holds back a sender that can send nothing', () => {
    const sms = { channel: 'sms', liveEnabled: true } as const;
    expect(senderHold({ ...sms, registrationStatus: 'pending', usRegistrationOnly: false })).toBe(
      'registration_pending',
    );
    expect(senderHold({ ...sms, registrationStatus: 'rejected', usRegistrationOnly: false })).toBe(
      'registration_rejected',
    );
    expect(senderHold({ ...sms, registrationStatus: 'approved', liveEnabled: false })).toBe(
      'live_disabled',
    );
    expect(
      senderHold({ channel: 'whatsapp', registrationStatus: 'not_started', liveEnabled: true }),
    ).toBe('registration_pending');
  });

  it('holds nothing back where texts abroad still go out (US-only registration)', () => {
    for (const registrationStatus of REGISTRATION_STATUSES) {
      expect(senderHold({ channel: 'sms', registrationStatus, liveEnabled: true })).toBeNull();
      expect(
        senderHold({
          channel: 'sms',
          registrationStatus,
          liveEnabled: true,
          usRegistrationOnly: true,
        }),
      ).toBeNull();
    }
  });

  it('agrees with composerState for every sender and recipient', () => {
    for (const channel of ['sms', 'whatsapp'] as const) {
      for (const registrationStatus of REGISTRATION_STATUSES) {
        for (const liveEnabled of [true, false]) {
          for (const usRegistrationOnly of [true, false, undefined]) {
            const sender = { registrationStatus, liveEnabled };
            const states = recipients.map((recipientE164) =>
              composerState({
                channel,
                consent: 'granted',
                sender,
                // Inside the WhatsApp window, so only the sender can pause it.
                lastInboundAt: inbound(1000),
                now,
                recipientE164,
                ...(usRegistrationOnly === undefined ? {} : { usRegistrationOnly }),
              }),
            );
            const hold = senderHold({
              channel,
              ...sender,
              ...(usRegistrationOnly === undefined ? {} : { usRegistrationOnly }),
            });
            const label = JSON.stringify({ channel, sender, usRegistrationOnly });
            if (hold === null) {
              expect(
                states.some((s) => s.mode === 'free'),
                `${label}: some recipient can be sent to`,
              ).toBe(true);
            } else {
              // Every recipient is paused; a US number may name its registration first.
              for (const s of states) expect(s.mode, label).toBe('paused');
              expect(states[recipients.indexOf(UK)], label).toMatchObject({ reason: hold });
            }
          }
        }
      }
    }
  });
});
