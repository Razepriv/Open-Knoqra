import { defaultComplianceTexts } from '@knoqra/core';
import { describe, expect, it } from 'vitest';
import type { ChannelStatus } from '../../lib/inbox';
import { channelAction, memberNote, needsNumber, signupWithoutNumber } from './channels-bar';
import { registrationRequest, smsEnableDescription } from './sms-enable-dialog';

const channel = (patch: Partial<ChannelStatus>): ChannelStatus => ({
  channel: 'sms',
  state: 'not_enabled',
  address: null,
  displayName: null,
  detail: '',
  sandbox: false,
  enable: { available: true, reason: 'ok' },
  registration: null,
  ...patch,
});

describe('channelAction', () => {
  it('offers Enable, Details or Fix to managers, and nothing to others', () => {
    expect(channelAction(channel({}))).toBe('Enable');
    expect(channelAction(channel({ state: 'pending' }))).toBe('Details');
    expect(channelAction(channel({ state: 'rejected' }))).toBe('Fix');
    expect(
      channelAction(channel({ enable: { available: false, reason: 'not_manager' } })),
    ).toBeNull();
  });
});

describe('needsNumber', () => {
  const noConnection = channel({ enable: { available: false, reason: 'no_connection' } });

  it('sends a workspace without a number to get one, where the edition provides numbers', () => {
    expect(needsNumber(noConnection, 'get_number')).toBe(true);
    expect(needsNumber({ ...noConnection, channel: 'whatsapp' }, 'get_number')).toBe(true);
  });

  it('leaves the channel alone with an own provider, a number, or another reason', () => {
    expect(needsNumber(noConnection, 'own_provider')).toBe(false);
    expect(needsNumber(noConnection, 'edition_number')).toBe(false);
    expect(needsNumber(channel({}), 'get_number')).toBe(false);
    expect(
      needsNumber(channel({ enable: { available: false, reason: 'not_manager' } }), 'get_number'),
    ).toBe(false);
    expect(needsNumber({ ...noConnection, state: 'live' }, 'get_number')).toBe(false);
  });
});

describe('signupWithoutNumber', () => {
  const noConnection = channel({ enable: { available: false, reason: 'no_connection' } });
  const whatsapp = { ...noConnection, channel: 'whatsapp' as const };

  it('lets WhatsApp start without a number where the edition signs it up itself', () => {
    expect(signupWithoutNumber(whatsapp, 'get_number', true)).toBe(true);
  });

  it('keeps SMS, an edition without a signup, and any other case on its usual path', () => {
    expect(signupWithoutNumber(noConnection, 'get_number', true)).toBe(false);
    expect(signupWithoutNumber(whatsapp, 'get_number', false)).toBe(false);
    expect(signupWithoutNumber(whatsapp, 'own_provider', true)).toBe(false);
    expect(signupWithoutNumber({ ...whatsapp, state: 'pending' }, 'get_number', true)).toBe(false);
    expect(
      signupWithoutNumber(
        { ...whatsapp, enable: { available: false, reason: 'not_manager' } },
        'get_number',
        true,
      ),
    ).toBe(false);
  });
});

describe('memberNote', () => {
  const member = { available: false, reason: 'not_manager' } as const;

  it('tells a member who can enable WhatsApp', () => {
    expect(memberNote(channel({ channel: 'whatsapp', enable: member }))).toBe(
      'Ask an owner or admin to enable WhatsApp.',
    );
  });

  it('says nothing for a live WhatsApp, SMS, or an owner or admin', () => {
    expect(memberNote(channel({ channel: 'whatsapp', state: 'live', enable: member }))).toBeNull();
    expect(memberNote(channel({ enable: member }))).toBeNull();
    expect(memberNote(channel({ channel: 'whatsapp' }))).toBeNull();
  });
});

describe('smsEnableDescription', () => {
  it('names the provider fee only for a workspace with its own provider account', () => {
    expect(smsEnableDescription('own_provider')).toMatch(/billed by your phone provider/);
    for (const line of ['get_number', 'edition_number'] as const) {
      expect(smsEnableDescription(line)).not.toMatch(/provider/);
      expect(smsEnableDescription(line)).toMatch(/Approval usually takes 1 to 3 business days/);
    }
  });
});

describe('registrationRequest', () => {
  const texts = defaultComplianceTexts({ brandName: 'Pat Plumbing', email: 'pat@example.test' });
  const form = {
    entityType: 'sole_proprietor' as const,
    brandName: ' Pat Plumbing ',
    legalName: 'ignored',
    ein: '12-3456789',
    firstName: 'Pat',
    lastName: 'Lee',
    email: 'pat@example.test',
    contactPhone: '+12025550123',
    street: '1 Main St',
    city: 'Springfield',
    state: 'il',
    postalCode: '62701',
    website: '',
    vertical: 'PROFESSIONAL' as const,
    usecase: 'CUSTOMER_CARE' as const,
  };

  it('sends a sole proprietor without EIN or use case, with the prefilled CTIA texts', () => {
    const body = registrationRequest(form, texts);
    expect(body).toMatchObject({
      entityType: 'sole_proprietor',
      brandName: 'Pat Plumbing',
      firstName: 'Pat',
      state: 'IL',
    });
    expect(body).not.toHaveProperty('ein');
    expect(body).not.toHaveProperty('usecase');
    expect(body).not.toHaveProperty('website');
    expect(body.optinMessage).toMatch(/Msg & data rates may apply/);
    expect(body.optinMessage).toMatch(/STOP/);
    expect(body.helpMessage).toContain('Pat Plumbing');
  });

  it('sends a business with its legal name, EIN and use case', () => {
    const body = registrationRequest({ ...form, entityType: 'private_profit' }, texts);
    expect(body).toMatchObject({
      legalName: 'ignored',
      ein: '12-3456789',
      usecase: 'CUSTOMER_CARE',
    });
    expect(body).not.toHaveProperty('firstName');
  });
});
