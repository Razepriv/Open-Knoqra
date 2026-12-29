import { describe, expect, it } from 'vitest';
import {
  SMS_RECEIVE_ONLY,
  smsReceiveOnly,
  smsSendingCopy,
  usRegistrationFromCheck,
  usRegistrationFromNumber,
  usRegistrationLabel,
} from './sms-status';

describe('SMS that only receives', () => {
  const sms = (holdsEverySend?: boolean) => ({
    channel: 'sms',
    ...(holdsEverySend === undefined ? {} : { holdsEverySend }),
  });

  it('is receive only when every SMS sender holds back every text', () => {
    expect(smsReceiveOnly([sms(true)])).toBe(true);
    expect(
      smsReceiveOnly([sms(true), sms(true), { channel: 'whatsapp', holdsEverySend: false }]),
    ).toBe(true);
  });

  it('is not when one SMS sender can send, or when nothing is known', () => {
    expect(smsReceiveOnly([sms(true), sms(false)])).toBe(false);
    // An older server leaves the field out; not loaded yet; no SMS sender at all.
    expect(smsReceiveOnly([sms()])).toBe(false);
    expect(smsReceiveOnly(undefined)).toBe(false);
    expect(smsReceiveOnly([])).toBe(false);
    expect(smsReceiveOnly([{ channel: 'whatsapp', holdsEverySend: true }])).toBe(false);
  });

  it('says so in plain words wherever the status shows', () => {
    expect(smsSendingCopy('pending', true)).toBe(SMS_RECEIVE_ONLY.line);
    expect(smsSendingCopy('approved', true)).toBe(SMS_RECEIVE_ONLY.line);
    for (const words of Object.values(SMS_RECEIVE_ONLY)) {
      expect(words).not.toMatch(/telnyx|provider|10dlc|carrier|cost|[–—]/i);
      expect(words).not.toMatch(/Canada|other countries/);
    }
  });
});

describe('the one SMS status message', () => {
  it('says other countries send and US phones need registration, followed by its status', () => {
    expect(smsSendingCopy('not_started')).toBe(
      'Texts to Canada and other countries send. Texts to US phones need US registration: not started.',
    );
    expect(smsSendingCopy('pending')).toContain('US registration: pending.');
    expect(smsSendingCopy('rejected')).toContain('US registration: rejected.');
  });

  it('says US phones send too once registration is approved', () => {
    expect(smsSendingCopy('approved')).toBe('Texts to Canada, the US and other countries send.');
  });

  it('labels the status the same way everywhere', () => {
    expect(usRegistrationLabel('not_started')).toBe('US registration not started');
    expect(usRegistrationLabel('approved')).toBe('US registration approved');
  });

  it('reads the server checks and number records', () => {
    expect(usRegistrationFromCheck('pass')).toBe('approved');
    expect(usRegistrationFromCheck('pending')).toBe('pending');
    expect(usRegistrationFromCheck('fail')).toBe('not_started');
    expect(usRegistrationFromCheck(undefined)).toBe('not_started');
    expect(usRegistrationFromNumber('registered')).toBe('approved');
    expect(usRegistrationFromNumber('none')).toBe('not_started');
    expect(usRegistrationFromNumber('failed')).toBe('rejected');
  });

  it('never names a provider or says 10DLC', () => {
    for (const status of ['not_started', 'pending', 'approved', 'rejected'] as const) {
      expect(smsSendingCopy(status)).not.toMatch(/telnyx|provider|10dlc/i);
    }
  });
});
