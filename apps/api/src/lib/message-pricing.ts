import { type MessagingChannel, messageCostMicros } from '@knoqra/core';
import type { Env } from '../env';

/**
 * What a message is charged as. WhatsApp bills a template by the category Meta gives it, and a
 * reply inside the 24-hour window as a service message; an SMS has no category.
 */
export type MessagePriceCategory = 'marketing' | 'utility' | 'authentication' | 'service';

export const MESSAGE_PRICE_CATEGORIES: readonly MessagePriceCategory[] = [
  'marketing',
  'utility',
  'authentication',
  'service',
];

/** What a price may depend on. */
export interface MessagePriceInput {
  channel: MessagingChannel;
  /** The category the message is charged as, or null when it is not known (an SMS, an unread template). */
  category: MessagePriceCategory | null;
  /** The recipient's number: a price may depend on the country. */
  toE164: string;
}

/**
 * How messages are priced. The core charges every message of a channel its flat rate; an extension
 * may price by category and destination. The price is held when the message is sent and captured
 * as held, so a change in prices never changes a message already sent.
 */
export interface MessagePricing {
  /** The price in micros, or null when it has none for this message (the flat rate applies). */
  price(env: Env, input: MessagePriceInput): number | null;
  /**
   * True when the edition sells no message on this channel to this number, so the send is refused
   * before anything is held or sent, instead of going out at the flat rate. Decided on the channel
   * and the recipient alone: a template's category is not known yet when it is asked. Without it,
   * every message has a price.
   */
  refuses?(env: Env, input: Pick<MessagePriceInput, 'channel' | 'toE164'>): boolean;
}

/** The pricing in force: the first extension's, or none (the core's flat rates). */
export function messagePricingOf(env: Pick<Env, 'EXTENSIONS'>): MessagePricing | null {
  for (const extension of env.EXTENSIONS ?? []) {
    if (extension.messagePricing) return extension.messagePricing;
  }
  return null;
}

/** True when the edition in force sells no message on this channel to this number (`refuses`). */
export function messageRefused(
  env: Env,
  input: Pick<MessagePriceInput, 'channel' | 'toE164'>,
): boolean {
  return messagePricingOf(env)?.refuses?.(env, input) === true;
}

/**
 * What one message is charged, in micros: the edition's price when it has one, else the channel's
 * flat rate. An answer that is not a whole non-negative number is ignored, so a faulty table can
 * never put a bad amount on the wallet.
 */
export function messagePriceMicros(env: Env, input: MessagePriceInput): number {
  const price = messagePricingOf(env)?.price(env, input) ?? null;
  return price !== null && Number.isSafeInteger(price) && price >= 0
    ? price
    : messageCostMicros(input.channel);
}
