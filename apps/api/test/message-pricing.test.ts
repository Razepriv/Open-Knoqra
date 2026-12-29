import { env } from 'cloudflare:workers';
import { MESSAGE_RATE_MICROS } from '@knoqra/core';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { ApiExtension } from '../src/extensions';
import { type MessagePricing, messagePriceMicros } from '../src/lib/message-pricing';

/*
 * The price of one message: the edition's when it has one, else the channel's flat rate. These are
 * the lookups the send's hold and the Desk's preview both make.
 */

const withPricing = (...pricings: (MessagePricing | undefined)[]): Env => ({
  ...env,
  EXTENSIONS: pricings.map((messagePricing): ApiExtension => ({ name: 'test', messagePricing })),
});

const input = {
  channel: 'whatsapp',
  category: 'utility',
  toE164: '+12025550100',
} as const;

describe('messagePriceMicros', () => {
  it('charges the flat rate without an extension', () => {
    expect(messagePriceMicros({ ...env, EXTENSIONS: [] }, input)).toBe(
      MESSAGE_RATE_MICROS.whatsapp,
    );
    expect(messagePriceMicros({ ...env, EXTENSIONS: [] }, { ...input, channel: 'sms' })).toBe(
      MESSAGE_RATE_MICROS.sms,
    );
  });

  it('uses the first extension price, with the category and the recipient', () => {
    const seen: unknown[] = [];
    const pricing = withPricing(undefined, {
      price: (_env, given) => {
        seen.push(given);
        return 15_000;
      },
    });
    expect(messagePriceMicros(pricing, input)).toBe(15_000);
    expect(seen).toEqual([input]);
  });

  it('keeps the flat rate when the extension has no price for the message', () => {
    expect(messagePriceMicros(withPricing({ price: () => null }), input)).toBe(
      MESSAGE_RATE_MICROS.whatsapp,
    );
  });

  it('ignores an answer that is not a whole non-negative number', () => {
    for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(messagePriceMicros(withPricing({ price: () => bad }), input)).toBe(
        MESSAGE_RATE_MICROS.whatsapp,
      );
    }
  });

  it('allows a price of zero', () => {
    expect(messagePriceMicros(withPricing({ price: () => 0 }), input)).toBe(0);
  });
});
