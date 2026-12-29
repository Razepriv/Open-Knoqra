import {
  type ComposerState,
  composerState,
  isSenderId,
  MESSAGING_CHANNELS,
  type MessagingChannel,
  type PermissionStatus,
  type SenderHoldReason,
  senderHold,
} from '@knoqra/core';
import { channelConnection, contact, contactPermissionEvent, type Tx } from '@knoqra/db';
import { and, desc, inArray } from 'drizzle-orm';
import type { Env } from '../env';
import { credentialFor, type Sender, toSender } from './senders';
import { smsRegistrationRefusal } from './sms-registration';
import type { ConversationRow } from './store';

/**
 * Whether US texting registration holds back only SMS to US numbers here (tenant `tx`). Not for a
 * workspace that may never register (an edition's `smsRegistrationRefusal`, for example numbers on
 * a provider account it shares): its texts would go out from that account, which is not priced
 * for texts abroad, so every SMS it sends waits for a registration, as before.
 */
export async function smsRegistrationUsOnly(tx: Tx, env: Env): Promise<boolean> {
  return (await smsRegistrationRefusal(tx, env)) === null;
}

/** A sender as the senders routes show it: with what holds back every message it would send. */
export interface SenderWithHold extends Sender {
  /** True when nothing can go out from this sender now, whoever it is to (`senderHold`). */
  holdsEverySend: boolean;
  /** Why, when `holdsEverySend`; otherwise null. */
  holdReason: SenderHoldReason | null;
}

/**
 * Adds to each sender whether the send path would hold back every message on it, by the rule the
 * composer and the send path use (`senderHold` in core, from `composerState`'s own checks) with the
 * same `usRegistrationOnly` answer, so a sender shown as able to send never has all its sends held
 * and the other way round (tenant `tx`). The edition is asked only when an SMS sender is not
 * approved, the only case its answer changes.
 */
export async function withSendHolds(
  tx: Tx,
  env: Env,
  senders: Sender[],
): Promise<SenderWithHold[]> {
  const asks = senders.some((s) => s.channel === 'sms' && s.registrationStatus !== 'approved');
  const usRegistrationOnly = asks ? await smsRegistrationUsOnly(tx, env) : true;
  return senders.map((sender) => {
    const holdReason = senderHold({
      channel: sender.channel,
      registrationStatus: sender.registrationStatus,
      liveEnabled: sender.liveEnabled,
      usRegistrationOnly,
    });
    return { ...sender, holdsEverySend: holdReason !== null, holdReason };
  });
}

/**
 * Composer state for a page of conversations without per-row queries: one query for the latest
 * permission per (contact, channel), one for the contacts' numbers (short codes and sender IDs,
 * which nothing can be sent to, and the country, since only US numbers need US texting
 * registration), one for the senders of the channels in use, and the Telnyx
 * credential check at most once, only when one of those senders is telnyx (pass `hasCredential`
 * when the caller already loaded it).
 */
export async function composerFor(
  tx: Tx,
  env: Env,
  conversations: ConversationRow[],
  now: Date,
  hasCredential?: boolean,
  /**
   * For an automatic answer to a keyword the contact just texted (HELP): a contact with no consent
   * on file is not held back for that. A recorded opt-out, withdrawal or Do not contact still is,
   * and every other rule applies.
   */
  opts: { keywordReply?: boolean } = {},
): Promise<Map<string, ComposerState>> {
  const result = new Map<string, ComposerState>();
  if (conversations.length === 0) return result;

  const contactIds = [...new Set(conversations.map((c) => c.contactId))];
  const rows = await tx
    .selectDistinctOn([contactPermissionEvent.contactId, contactPermissionEvent.channel])
    .from(contactPermissionEvent)
    .where(
      and(
        inArray(contactPermissionEvent.contactId, contactIds),
        inArray(contactPermissionEvent.channel, [...MESSAGING_CHANNELS]),
      ),
    )
    .orderBy(
      contactPermissionEvent.contactId,
      contactPermissionEvent.channel,
      desc(contactPermissionEvent.createdAt),
      desc(contactPermissionEvent.id),
    );
  const consent = new Map<string, PermissionStatus>();
  for (const row of rows) consent.set(`${row.contactId}:${row.channel}`, row.status);

  const addresses = await tx
    .select({ id: contact.id, phoneE164: contact.phoneE164 })
    .from(contact)
    .where(inArray(contact.id, contactIds));
  const receiveOnly = new Set(addresses.filter((c) => isSenderId(c.phoneE164)).map((c) => c.id));
  const phones = new Map(addresses.map((c) => [c.id, c.phoneE164] as const));

  const channels = [...new Set(conversations.map((c) => c.channel))];
  const connections = await tx
    .select()
    .from(channelConnection)
    .where(inArray(channelConnection.channel, channels));
  const credential = await credentialFor(tx, connections, hasCredential);
  const senders = new Map<MessagingChannel, Sender>();
  for (const row of connections) senders.set(row.channel, toSender(row, env, credential));
  // Asked only when an SMS sender is not approved: the only case it changes.
  const smsSender = senders.get('sms');
  const usRegistrationOnly =
    smsSender !== undefined && smsSender.registrationStatus !== 'approved'
      ? await smsRegistrationUsOnly(tx, env)
      : true;

  for (const conv of conversations) {
    const recorded = consent.get(`${conv.contactId}:${conv.channel}`);
    result.set(
      conv.id,
      composerState({
        channel: conv.channel,
        consent: opts.keywordReply && recorded === undefined ? 'granted' : recorded,
        sender: senders.get(conv.channel) ?? null,
        lastInboundAt: conv.lastInboundAt,
        now,
        receiveOnly: receiveOnly.has(conv.contactId),
        // US texting registration holds back SMS to US numbers only.
        recipientE164: phones.get(conv.contactId) ?? null,
        usRegistrationOnly,
      }),
    );
  }
  return result;
}
