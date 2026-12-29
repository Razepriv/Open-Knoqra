import type { MessagingChannel, RegistrationStatus } from '@knoqra/core';
import {
  type ChannelConnection,
  channelConnection,
  channelRoute,
  type PhoneNumberRow,
  type ProviderCredentialRow,
  phoneNumber,
  providerCredential,
  smsRegistration,
  type Tx,
} from '@knoqra/db';
import { FakeProvider, type MessagingProvider, TelnyxMessagingProvider } from '@knoqra/providers';
import { and, asc, eq } from 'drizzle-orm';
import type { Env } from '../env';
import { fakeProviderEnabled } from '../lib/fake-provider';
import { logger } from '../lib/logger';
import { isValidMasterKey, openSecret, telnyxKeyAad } from '../lib/secret-envelope';
import { connectionRefused } from '../lib/voice-provider';
import { adapterFor } from '../lib/webhook-adapter';
import { isActiveSynced, registrationFor, sendableFor } from '../services/sender-registration';
import { dropReleasedRoute, takeOverRoute } from './routing';

export interface Sender {
  id: string;
  channel: MessagingChannel;
  provider: 'fake' | 'telnyx';
  address: string;
  registrationStatus: RegistrationStatus;
  sandbox: boolean;
  liveEnabled: boolean;
}

export const SANDBOX_PREFIX = 'sandbox:';

/** Whether the organization has a saved Telnyx credential (RLS-scoped `tx`). */
export async function hasTelnyxCredential(tx: Tx): Promise<boolean> {
  const [row] = await tx
    .select({ id: providerCredential.id })
    .from(providerCredential)
    .where(eq(providerCredential.provider, 'telnyx'))
    .limit(1);
  return row !== undefined;
}

/**
 * Whether sends through this provider are switched on. Telnyx is live when it is the deployment's
 * provider and the organization saved a Telnyx credential. Whether this workspace may send on a
 * channel is its own registration status (US texting registration, Meta's approval), read from
 * the provider by the number sync and checked by the composer: the deployment-wide
 * SMS_10DLC_APPROVED and WHATSAPP_META_APPROVED flags are retired.
 */
export function liveEnabled(
  provider: 'fake' | 'telnyx',
  _channel: MessagingChannel,
  env: Env,
  hasCredential: boolean,
): boolean {
  if (provider === 'fake') return adapterFor('fake', env) !== null;
  return env.PROVIDER === 'telnyx' && hasCredential;
}

export function toSender(row: ChannelConnection, env: Env, hasCredential: boolean): Sender {
  return {
    id: row.id,
    channel: row.channel,
    provider: row.provider,
    address: row.address,
    registrationStatus: row.registrationStatus,
    sandbox: row.provider === 'fake',
    liveEnabled: liveEnabled(row.provider, row.channel, env, hasCredential),
  };
}

/** The credential flag as given, or loaded once when some telnyx row needs it. */
export async function credentialFor(
  tx: Tx,
  rows: ChannelConnection[],
  hasCredential: boolean | undefined,
): Promise<boolean> {
  if (hasCredential !== undefined) return hasCredential;
  return rows.some((row) => row.provider === 'telnyx') ? hasTelnyxCredential(tx) : false;
}

/**
 * The channel's sender. Pass `hasCredential` when the caller already loaded it for this request;
 * otherwise it is read here, and only for a telnyx sender.
 */
export async function senderFor(
  tx: Tx,
  env: Env,
  channel: MessagingChannel,
  hasCredential?: boolean,
): Promise<Sender | null> {
  const [row] = await tx
    .select()
    .from(channelConnection)
    .where(eq(channelConnection.channel, channel))
    .limit(1);
  if (!row) return null;
  return toSender(row, env, await credentialFor(tx, [row], hasCredential));
}

export async function listSenders(tx: Tx, env: Env, hasCredential?: boolean): Promise<Sender[]> {
  const rows = await tx.select().from(channelConnection).orderBy(asc(channelConnection.channel));
  const credential = await credentialFor(tx, rows, hasCredential);
  return rows.map((row) => toSender(row, env, credential));
}

/** Decrypts a vault row's Telnyx key for one use. Throws SecretEnvelopeError; never log it. */
export function openTelnyxKey(
  credential: ProviderCredentialRow,
  masterKeyBase64: string,
): Promise<string> {
  return openSecret(
    {
      ciphertext: credential.apiKeyCiphertext,
      iv: credential.apiKeyIv,
      dekWrapped: credential.dekWrapped,
      dekIv: credential.dekIv,
      keyFingerprint: credential.keyFingerprint,
    },
    { masterKeyBase64, aad: telnyxKeyAad(credential.organizationId) },
  );
}

/**
 * The organization's Telnyx credential (RLS-scoped `tx`), or null without one or when an edition
 * refuses it (ApiExtension.connectionRefused): its key then reaches no provider.
 */
async function usableTelnyxCredential(tx: Tx, env: Env): Promise<ProviderCredentialRow | null> {
  const [credential] = await tx
    .select()
    .from(providerCredential)
    .where(eq(providerCredential.provider, 'telnyx'))
    .limit(1);
  if (!credential || (await connectionRefused(tx, env, credential))) return null;
  return credential;
}

/**
 * The organization's Telnyx API key, decrypted for one use (never cached, never logged), or null
 * without a usable credential or a readable key.
 */
export async function telnyxApiKey(tx: Tx, env: Env): Promise<string | null> {
  const masterKeyBase64 = env.CREDENTIALS_MASTER_KEY;
  if (!isValidMasterKey(masterKeyBase64)) return null;
  const credential = await usableTelnyxCredential(tx, env);
  if (!credential) return null;
  try {
    return await openTelnyxKey(credential, masterKeyBase64);
  } catch (error) {
    logger.warn('messaging.credential_unreadable', {
      orgId: credential.organizationId,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

/**
 * The organization's Telnyx messaging client, whatever its senders' states: for reads that need the
 * key (downloading inbound files). Null without a credential or a readable key.
 */
export async function telnyxMessagingClient(
  tx: Tx,
  env: Env,
  fetchImpl?: typeof fetch,
): Promise<TelnyxMessagingProvider | null> {
  const apiKey = await telnyxApiKey(tx, env);
  return apiKey
    ? new TelnyxMessagingProvider({ apiKey, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
    : null;
}

/**
 * The provider a sender sends through, or null when it cannot send here. For a live telnyx sender
 * the vault key is decrypted for this one send (never cached, never logged) with the same envelope
 * helpers as voice. `fetchImpl` is for tests: no network in tests.
 */
export async function messagingProviderFor(
  tx: Tx,
  sender: Sender,
  env: Env,
  fetchImpl?: typeof fetch,
): Promise<MessagingProvider | null> {
  if (sender.provider === 'fake') {
    if (!fakeProviderEnabled(env) || !env.FAKE_WEBHOOK_SECRET) return null;
    return new FakeProvider({
      webhookSecret: env.FAKE_WEBHOOK_SECRET,
      messageIdFactory: () => `fake_msg_${crypto.randomUUID().replaceAll('-', '')}`,
    });
  }
  if (!sender.liveEnabled) return null;
  const masterKeyBase64 = env.CREDENTIALS_MASTER_KEY;
  if (!isValidMasterKey(masterKeyBase64)) return null;
  const credential = await usableTelnyxCredential(tx, env);
  if (!credential) return null;
  let apiKey: string;
  try {
    apiKey = await openTelnyxKey(credential, masterKeyBase64);
  } catch (error) {
    // Ids and the error name only: never key material.
    logger.warn('messaging.credential_unreadable', {
      orgId: credential.organizationId,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
  return new TelnyxMessagingProvider({ apiKey, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}

/**
 * Deletes the organization's telnyx senders (RLS-scoped `tx`). The FK cascade, run as the table
 * owner, removes their routes, so none of their numbers resolves to this workspace any more. Called
 * in the same transaction that removes the Telnyx credential or replaces it with another key
 * (ruling AP): a route must not outlive the credential that proved the number was ours. Sandbox
 * senders are kept.
 */
export async function dropTelnyxSenders(tx: Tx): Promise<number> {
  const dropped = await tx
    .delete(channelConnection)
    .where(eq(channelConnection.provider, 'telnyx'))
    .returning({ id: channelConnection.id });
  return dropped.length;
}

/** The org's synced Telnyx number with this address, if the last sync listed one. */
export async function syncedTelnyxNumber(
  tx: Tx,
  e164: string,
): Promise<PhoneNumberRow | undefined> {
  const [row] = await tx
    .select()
    .from(phoneNumber)
    .where(and(eq(phoneNumber.provider, 'telnyx'), eq(phoneNumber.e164, e164)))
    .limit(1);
  return row;
}

/**
 * Brings the telnyx senders in line with the synced numbers, in the sync transaction after the
 * numbers are written. A sender whose number is no longer an active synced Telnyx number that can
 * send on its channel is deleted with its routes: the workspace no longer controls it. Every other
 * sender takes the registration status its number gives (10DLC for SMS, Meta's approval for
 * WhatsApp). When the sync could not read WhatsApp (`whatsappSynced` false) WhatsApp senders are
 * left as they are, unless their number is no longer an active synced number. A channel with no
 * sender at all gets one when a number qualifies: the account's WhatsApp number (approved first,
 * then the caller id), and for SMS the number the SMS Enable flow registered.
 *
 * `receiveOnlySms` is for a workspace that may never register for US texting (an edition's
 * `smsRegistrationRefusal`, for example numbers on a provider account it shares): with no
 * registration, its caller id, or else its first SMS number, becomes the SMS sender with the
 * registration status the number gives (not started), and every other SMS number it holds routes
 * to that sender, so texts to any of them reach the Inbox. The composer
 * keeps SMS to US numbers paused until a registration is approved, which here never happens.
 */
export async function refreshTelnyxSenders(
  tx: Tx,
  opts: { orgId?: string; whatsappSynced?: boolean; receiveOnlySms?: boolean } = {},
): Promise<void> {
  const whatsappSynced = opts.whatsappSynced !== false;
  const senders = await tx.select().from(channelConnection).for('update');
  /** Senders this refresh deleted: their channels may take another number below. */
  const dropped = new Set<string>();
  const numbers = await tx.select().from(phoneNumber).where(eq(phoneNumber.provider, 'telnyx'));
  const byE164 = new Map(numbers.map((n) => [n.e164, n]));
  for (const sender of senders.filter((s) => s.provider === 'telnyx')) {
    const row = byE164.get(sender.address);
    if (sender.channel === 'whatsapp' && !whatsappSynced) {
      // WhatsApp's facts are unknown this time, so the sender keeps its state; but a number the
      // account no longer lists as active has left the workspace whatever WhatsApp says.
      if (!isActiveSynced(row)) {
        await tx.delete(channelConnection).where(eq(channelConnection.id, sender.id));
        dropped.add(sender.id);
      }
      continue;
    }
    if (!row || sendableFor(row, sender.channel) !== 'ok') {
      await tx.delete(channelConnection).where(eq(channelConnection.id, sender.id));
      dropped.add(sender.id);
      continue;
    }
    const registrationStatus = registrationFor(row, sender.channel);
    if (registrationStatus !== sender.registrationStatus) {
      await tx
        .update(channelConnection)
        .set({ registrationStatus })
        .where(eq(channelConnection.id, sender.id));
    }
  }
  const orgId = opts.orgId ?? numbers[0]?.organizationId;
  if (!orgId) return;
  // A channel whose sender was just deleted takes another number now, not at the next sync.
  const taken = new Set(senders.filter((s) => !dropped.has(s.id)).map((s) => s.channel));
  if (!taken.has('whatsapp') && whatsappSynced) {
    const candidate = await whatsappCandidate(tx, numbers);
    if (candidate) await adoptSender(tx, orgId, 'whatsapp', candidate);
  }
  if (!taken.has('sms')) {
    const [registration] = await tx
      .select({ phone: smsRegistration.phoneE164 })
      .from(smsRegistration)
      .limit(1);
    const registered = registration ? byE164.get(registration.phone) : undefined;
    if (registered && sendableFor(registered, 'sms') === 'ok') {
      await adoptSender(tx, orgId, 'sms', registered);
    } else if (opts.receiveOnlySms === true) {
      // Also past a registration whose number the workspace no longer has (one made before it
      // moved to a shared account): it can never register again, so it would never get one.
      const candidate = await receiveOnlySmsCandidate(tx, numbers);
      if (candidate) await adoptSender(tx, orgId, 'sms', candidate);
    }
  }
  if (opts.receiveOnlySms === true) await routeEverySmsNumber(tx, orgId, numbers);
}

/**
 * A workspace that may never register has one SMS sender but may hold several numbers: each of
 * them routes to that sender, so a text to any of them reaches the Inbox (replies go out from the
 * sender's number). A number another workspace still holds keeps its route there; a route of a
 * workspace that no longer holds the number is taken over (only that route: its sender stays). The
 * route of a number this workspace no longer holds is dropped.
 */
async function routeEverySmsNumber(
  tx: Tx,
  orgId: string,
  numbers: PhoneNumberRow[],
): Promise<void> {
  const [sender] = await tx
    .select({ id: channelConnection.id, address: channelConnection.address })
    .from(channelConnection)
    .where(and(eq(channelConnection.channel, 'sms'), eq(channelConnection.provider, 'telnyx')))
    .limit(1);
  if (!sender) return;
  const usable = new Set(numbers.filter((n) => sendableFor(n, 'sms') === 'ok').map((n) => n.e164));
  // Routes are readable across workspaces (route_lookup), so these are filtered to this one.
  const routed = await tx
    .select({ address: channelRoute.address })
    .from(channelRoute)
    .where(
      and(
        eq(channelRoute.organizationId, orgId),
        eq(channelRoute.provider, 'telnyx'),
        eq(channelRoute.channel, 'sms'),
      ),
    );
  const mine = new Set(routed.map((r) => r.address));
  for (const address of [...usable].sort()) {
    if (mine.has(address)) continue;
    if (!(await takeOverRoute(tx, orgId, 'telnyx', 'sms', address))) continue;
    await tx
      .insert(channelRoute)
      .values({
        organizationId: orgId,
        provider: 'telnyx',
        channel: 'sms',
        address,
        connectionId: sender.id,
      })
      .onConflictDoNothing({
        target: [channelRoute.provider, channelRoute.channel, channelRoute.address],
      });
  }
  for (const address of mine) {
    if (address !== sender.address && !usable.has(address)) {
      await dropReleasedRoute(tx, orgId, 'telnyx', 'sms', address);
    }
  }
}

/**
 * Routes every SMS number of a workspace that may never register to its SMS sender, after a write
 * that replaced the sender (its routes went with the old connection). Inside the number lock.
 */
export async function routeReceiveOnlySmsNumbers(tx: Tx, orgId: string): Promise<void> {
  const numbers = await tx.select().from(phoneNumber).where(eq(phoneNumber.provider, 'telnyx'));
  await routeEverySmsNumber(tx, orgId, numbers);
}

/** The number to make a receive-only SMS sender: the caller id, else the first SMS number. */
async function receiveOnlySmsCandidate(
  tx: Tx,
  numbers: PhoneNumberRow[],
): Promise<PhoneNumberRow | undefined> {
  const usable = numbers
    .filter((n) => sendableFor(n, 'sms') === 'ok')
    .sort((a, b) => a.e164.localeCompare(b.e164));
  if (usable.length === 0) return undefined;
  const [credential] = await tx
    .select({ callerId: providerCredential.callerIdE164 })
    .from(providerCredential)
    .where(eq(providerCredential.provider, 'telnyx'))
    .limit(1);
  return usable.find((n) => n.e164 === credential?.callerId) ?? usable[0];
}

/** The number to make the WhatsApp sender: approved before pending, the caller id first. */
async function whatsappCandidate(
  tx: Tx,
  numbers: PhoneNumberRow[],
): Promise<PhoneNumberRow | undefined> {
  const usable = numbers.filter(
    (n) => sendableFor(n, 'whatsapp') === 'ok' && n.whatsappStatus !== 'rejected',
  );
  if (usable.length === 0) return undefined;
  const [credential] = await tx
    .select({ callerId: providerCredential.callerIdE164 })
    .from(providerCredential)
    .where(eq(providerCredential.provider, 'telnyx'))
    .limit(1);
  const rank = (n: PhoneNumberRow) =>
    (n.whatsappStatus === 'approved' ? 0 : 2) + (n.e164 === credential?.callerId ? 0 : 1);
  return [...usable].sort((a, b) => rank(a) - rank(b) || a.e164.localeCompare(b.e164))[0];
}

/**
 * Makes a synced number the channel's sender with its route. A number already routed to another
 * workspace that still holds it is left alone (routes are readable across workspaces, ruling AJ);
 * a route whose workspace no longer holds the number is taken over (messaging/routing.ts).
 */
async function adoptSender(
  tx: Tx,
  orgId: string,
  channel: MessagingChannel,
  row: PhoneNumberRow,
): Promise<void> {
  const [routed] = await tx
    .select({ orgId: channelRoute.organizationId })
    .from(channelRoute)
    .where(
      and(
        eq(channelRoute.provider, 'telnyx'),
        eq(channelRoute.channel, channel),
        eq(channelRoute.address, row.e164),
      ),
    )
    .limit(1);
  if (routed && routed.orgId !== orgId) {
    if (!(await takeOverRoute(tx, orgId, 'telnyx', channel, row.e164))) return;
  }
  const [created] = await tx
    .insert(channelConnection)
    .values({
      organizationId: orgId,
      channel,
      provider: 'telnyx',
      address: row.e164,
      registrationStatus: registrationFor(row, channel),
    })
    .onConflictDoNothing()
    .returning({ id: channelConnection.id });
  if (!created) return;
  await tx
    .insert(channelRoute)
    .values({
      organizationId: orgId,
      provider: 'telnyx',
      channel,
      address: row.e164,
      connectionId: created.id,
    })
    .onConflictDoNothing({
      target: [channelRoute.provider, channelRoute.channel, channelRoute.address],
    });
}
