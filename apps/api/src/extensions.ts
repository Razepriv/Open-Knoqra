import type { OpenAPIHono } from '@hono/zod-openapi';
import type { CallState, HangupCause, LedgerKind, MessagingChannel } from '@knoqra/core';
import type { Database, ProviderCredentialRow, Tx } from '@knoqra/db';
import type { BetterAuthPlugin } from 'better-auth';
import type { SignUpAttribution } from './auth/sign-up-attribution';
import type { CronJob } from './cron/jobs';
import type { EmailLink, Step } from './email/layout';
import type { NewsletterChange } from './email/newsletter';
import type { Env } from './env';
import type { CallJson } from './lib/call-json';
import type { AppEnv } from './lib/context';
import type { IncludedUsage } from './lib/included-usage';
import type { MessagePricing } from './lib/message-pricing';
import type { OutboundCallGuard } from './lib/outbound-call-guard';
import type { CallPricing } from './lib/pricing';
import type { ProviderAccess } from './lib/provider-access';
import type { MergedConversations } from './messaging/store';
import type { OttoPlanAccess } from './otto/access';

/** A verified provider webhook whose event type the core does not model. */
export interface ProviderWebhookDelivery {
  provider: string;
  /** The provider's event type, as it sent it. */
  eventType: string;
  /** The parsed JSON body (its signature already checked). */
  body: unknown;
  /**
   * Set for a per-connection URL: the workspace whose own key verified the delivery, and the only
   * workspace it may change. Null for the platform URL.
   */
  connectorOrgId: string | null;
  /** Runs work after the response (the request's `waitUntil`). */
  waitUntil: (promise: Promise<unknown>) => void;
  /** Set when a kept delivery is tried again: `body` is then what `recoverableWebhook` kept. */
  replay?: boolean;
}

/** A call event that was just applied and committed (events/call-handler.ts). */
export interface AppliedCallEvent {
  orgId: string;
  call: CallJson;
  provider: string;
  /** The provider's id for the call (Telnyx's call control id), when it is known. */
  providerCallId: string | null;
  /** The state change this event made, or null when it changed nothing. */
  transition: { from: CallState; to: CallState } | null;
  /** True when this event ended the call. */
  ended: boolean;
  /** The voicemail this event stored, or null. */
  voicemailId: string | null;
}

/**
 * An outgoing call the call guard must stop (an emergency number, or no KNOQRA authorization) but
 * cannot trace to a workspace: an event on a shared webhook URL whose caller id is no workspace's
 * number (events/call-guard.ts).
 */
export interface UntracedCall {
  /** The Telnyx connection that placed the call, when Telnyx reported it. */
  connectionId: string | null;
}

/**
 * A call leg an edition placed itself to ring a workspace's login for an inbound call (see
 * ApiExtension.ringLeg).
 */
export interface RingLeg {
  /** The provider's id for the caller's leg it rings for: the inbound call's own. */
  callerCallId: string;
  /** Ends the caller's leg, with a key that reaches it. */
  endCaller: () => Promise<void>;
  /**
   * Optional, instead of `endCaller` when the leg ended before anyone answered (its timeout, a
   * decline, a login that could not be reached; never when the caller left): what happens to the
   * caller, for example a voicemail. It must take care of the caller's leg itself (answer it, or
   * refuse it when it cannot), and be safe to run again: the event that ended the leg may be
   * applied twice. Throwing retries the event. `db` is the handler's open database (never close
   * it); `orgId` is the workspace of the inbound call, or null while that call is not known yet.
   */
  missCaller?: (cause: HangupCause, call: { db: Database; orgId: string | null }) => Promise<void>;
}

/** A new inbound message, just stored and committed (messaging/ingest.ts). Ids only. */
export interface ReceivedMessageEvent {
  orgId: string;
  conversationId: string;
  messageId: string;
  contactId: string;
  channel: MessagingChannel;
}

/** A sign-up that carried an invitation token (`inviteToken` in the `/sign-up/email` body). */
export interface SignUpInvite {
  userId: string;
  /** The new account's address, as Better Auth stored it. */
  email: string;
  inviteToken: string;
}

/** A contact merge, inside its transaction (routes/contact-duplicates.ts). Ids only. */
export interface ContactsMergedEvent {
  orgId: string;
  /** The contact that survives. */
  targetId: string;
  /** The contact merged away. It stays as a row; its `merged_into_id` is set after this hook, in the same transaction. */
  sourceId: string;
  /** Threads re-pointed whole, and threads folded into the target's (deleted after this hook). */
  conversations: MergedConversations;
}

/** An edition's welcome email steps (`ApiExtension.welcomeSteps`). */
export interface WelcomeSteps {
  /** The button above the steps; null shows none. */
  primary: EmailLink | null;
  steps: readonly Step[];
}

/** An open database an after-commit hook may use (and must not close), instead of its own. */
export interface HookDb {
  db?: Database;
}

/**
 * A bundle of features mounted on top of the open-source core: the extension point for editions.
 *
 * The core API runs with no extensions. Another edition builds its Worker with
 * `createWorker([extension])` (worker.ts), and each slot below is mounted at a fixed place in the
 * request chain by `createApp` (app.ts). Core code never imports an extension: extensions import
 * core. See EDITIONS.md.
 */
/** A contact's consent on some channels changed to `status` (contact-permissions routes). */
export interface ConsentChange {
  orgId: string;
  contactId: string;
  channels: readonly string[];
  status: string;
}

/** A voicemail as `ApiExtension.voicemailAudioUrl` sees it. */
export interface VoicemailAudio {
  id: string;
  orgId: string;
  /** Where its file is kept in the media bucket, or null when none was kept. */
  recordingKey: string | null;
}

export interface ApiExtension {
  /** A short name, for logs. */
  name: string;
  /** Webhook routes, mounted before the generic `/webhooks/:provider` route (no session). */
  webhooks?: (app: OpenAPIHono<AppEnv>) => void;
  /** Session-free pages, mounted before `/api/auth/*`. */
  publicRoutes?: (app: OpenAPIHono<AppEnv>) => void;
  /**
   * Better Auth plugins of the edition, added after the core's (auth/auth.ts), for example an
   * endpoint that turns a one-time emailed link into a session. Built per request, like the rest
   * of Better Auth. A plugin that creates a session must leave an account with two-factor on at the
   * code step, as the password sign-in does. Their endpoints are reached over HTTP only: they are
   * not in the `Auth` type.
   */
  authPlugins?: (env: Env, db: Database) => readonly BetterAuthPlugin[];
  /**
   * Session middleware: mounted after the tenant check and the core rate limits,
   * before every core session route, so it can refuse a core request for the edition's reasons
   * (for example a per-workspace call cap). `c.var.tenant` and `c.var.db` are set.
   */
  sessionGuards?: (app: OpenAPIHono<AppEnv>) => void;
  /** Session routes under `/api/v1/*`, mounted after the tenant check. */
  routes?: (app: OpenAPIHono<AppEnv>) => void;
  /**
   * Adapts a workspace's provider access before any caller uses it (lib/provider-access.ts), inside
   * that workspace's tenant transaction: for example to scope an account the edition shares between
   * workspaces to the numbers this one owns. Each extension that sets one runs in turn.
   */
  providerAccess?: (
    tx: Tx,
    env: Env,
    orgId: string,
    access: ProviderAccess,
    opts: { fetch?: typeof fetch },
  ) => Promise<ProviderAccess>;
  /**
   * Whether the workspace may no longer use its stored provider connection's key itself, read
   * inside its tenant transaction: for example a connection the edition provisioned on an account
   * it shares between workspaces, once that account is switched off or moved to another
   * connection. A refused connection mints no browser login, authorizes no call and sends no
   * message, as if the workspace had none (lib/voice-provider.ts); hang-ups that end a call still
   * use it. Every extension that sets one is asked, and any refusal refuses; the core refuses none.
   */
  connectionRefused?: (tx: Tx, env: Env, connection: ProviderCredentialRow) => Promise<boolean>;
  /**
   * Whose provider account the workspace's stored connection is on, read inside its tenant
   * transaction: `managed` for a connection the edition provisioned on an account it shares between
   * workspaces (its platform account), whose key, balance and account details are the edition's
   * and never shown to the workspace; `own` for the workspace's own account. Any extension that
   * answers `managed` makes it managed; the core treats every connection as the workspace's own
   * (lib/credential-source.ts).
   */
  credentialSource?: (
    tx: Tx,
    env: Env,
    connection: ProviderCredentialRow,
  ) => Promise<'own' | 'managed'>;
  /** How calls are priced. The first extension that sets one wins; the core prices calls flat. */
  pricing?: CallPricing;
  /**
   * How messages are priced, by category and destination (lib/message-pricing.ts). The first
   * extension that sets one wins; the core charges each channel a flat rate.
   */
  messagePricing?: MessagePricing;
  /**
   * Included usage drawn before the wallet (lib/included-usage.ts): for example a paid plan's
   * monthly call minutes and texts. The first extension that sets one wins; the core includes
   * nothing, so every call and message is charged to the wallet.
   */
  includedUsage?: IncludedUsage;
  /**
   * Scheduled jobs of the edition, run beside the core's (cron/run.ts). Each cron expression must
   * also be in the edition's wrangler config (`triggers.crons`) and must not be a core job's.
   */
  cronJobs?: readonly CronJob[];
  /**
   * The workspace's plan name for the welcome email, read inside that workspace's tenant
   * transaction. The first extension that sets one wins; the core names no plan.
   */
  planName?: (tx: Tx) => Promise<string | null>;
  /**
   * The welcome email's main button and first steps, read inside the new workspace's tenant
   * transaction. `number` is the workspace's first active number, formatted, or null. A link may
   * be a Desk path (`/numbers`) or a full URL. The first extension that answers (not null) wins;
   * without one the core's own are sent: "Open your Desk" and three steps in the Desk.
   */
  welcomeSteps?: (
    tx: Tx,
    env: Env,
    facts: { number: string | null },
  ) => Promise<WelcomeSteps | null>;
  /**
   * Otto for a workspace that has not connected its own OpenAI key or ChatGPT, read inside the
   * workspace's tenant transaction (otto/access.ts): included with the edition's model, or an
   * upgrade prompt. The first extension that answers wins; `undefined` leaves it to the
   * instance's `AI_PROVIDER`. The core includes nothing.
   */
  ottoPlan?: (tx: Tx, env: Env) => Promise<OttoPlanAccess | undefined>;
  /**
   * Runs in the background after a user's newsletter choice changes (sign-up, Settings or the
   * unsubscribe link), for example to keep a mailing list in step. Errors are logged, never shown.
   */
  newsletterChanged?: (env: Env, change: NewsletterChange) => Promise<void>;
  /**
   * Runs in the background after a contact's consent changed (Contacts, or do not contact), for
   * example to stop something the contact no longer agrees to. Errors are logged, never shown.
   */
  consentChanged?: (env: Env, change: ConsentChange) => Promise<void>;
  /**
   * Account deletion, before anything is deleted: a workspace is about to close because its only
   * member deletes their account (account/delete-account.ts). Stop what still bills or renews, for
   * example cancel a subscription. Throwing stops the deletion with nothing changed. Return
   * `keepProviderAccess: true` when the workspace's provider credential must stay so numbers can
   * still be released later.
   */
  beforeWorkspaceClose?: (
    env: Env,
    db: Database,
    orgId: string,
  ) => Promise<{ keepProviderAccess?: boolean } | undefined>;
  /**
   * Account deletion, inside the deletion transaction (tenant context set to `orgId`), before the
   * core removes the workspace's data: the edition removes or anonymises its own tables.
   */
  closeWorkspace?: (tx: Tx, orgId: string) => Promise<void>;
  /**
   * A member leaves a workspace (removed by an owner or admin, or by deleting their account), in
   * that workspace's tenant transaction, after the core re-owned their tasks and before the
   * membership or the user row goes. Hand the edition's own records (deals, threads, settings) to
   * `opts.reassignTo`, another member. `opts.actorUserId` is who removed them (the member themselves
   * when they delete their account). Throwing stops the removal with nothing changed.
   */
  memberRemoved?: (
    tx: Tx,
    orgId: string,
    userId: string,
    opts: { reassignTo: string; actorUserId: string },
  ) => Promise<void>;
  /**
   * A contact merge, in its tenant transaction, after history and threads moved and before the
   * folded threads are deleted: re-point the edition's rows keyed on the source contact or a folded
   * thread. Throwing rolls the whole merge back, so a merge never leaves edition rows behind.
   */
  contactsMerged?: (tx: Tx, merge: ContactsMergedEvent) => Promise<void>;
  /**
   * Usage page names for the edition's own ledger lines, by `ref_type` and entry kind, for example
   * `{ seat: { fee: 'Extra seats' } }`. The core's own names win where both name a line.
   */
  ledgerDescriptions?: Readonly<Record<string, Partial<Record<LedgerKind, string>>>>;
  /**
   * A verified webhook whose event type the core does not model (the core answers 200 and drops
   * it). Return true when the extension handled it; every extension that sets this is asked until
   * one does. Throwing answers 500 so the provider delivers it again, so a handler must be
   * idempotent.
   */
  providerWebhook?: (env: Env, delivery: ProviderWebhookDelivery) => Promise<boolean>;
  /**
   * What to keep of a `providerWebhook` delivery until it is handled, so that one that failed is
   * offered again later (`replay`), long after the provider stopped sending it: the event's id and
   * a body with nothing private in it (no signed links, no phone numbers, nothing said or
   * written). Null, or no hook, keeps nothing. The first non-null answer wins.
   */
  recoverableWebhook?: (
    delivery: Pick<ProviderWebhookDelivery, 'provider' | 'eventType' | 'body'>,
  ) => { id: string; body: unknown } | null;
  /**
   * A short-lived link that plays a voicemail's stored file (the voicemail JSON's `audioUrl`), or
   * null when the extension has none for it. The core stores no voicemail audio of its own, so
   * without an extension every voicemail's `audioUrl` is null. The first non-null answer wins.
   */
  voicemailAudioUrl?: (env: Env, voicemail: VoicemailAudio) => Promise<string | null>;
  /**
   * Runs after a call event is applied and committed, beside the realtime fan-out (provider events
   * and the stale-call sweep), for example to start something when a call is answered. Best
   * effort: an error is logged and swallowed, and the event is not applied again. `hook.db`, when
   * given, is the caller's open database (the queue's pool): use it instead of opening a
   * connection, and never close it.
   */
  afterCallApplied?: (env: Env, event: AppliedCallEvent, hook?: HookDb) => Promise<void>;
  /**
   * Why the workspace may not register for US business texting (10DLC) on its provider account,
   * read inside its tenant transaction, or null when it may: for example a provider account the
   * edition shares between workspaces, where registrations would be its own. Plain words, shown in
   * the Desk. Every extension that sets one is asked, and any refusal refuses; the core allows it.
   * A refused workspace's registration in progress is stopped (rejected) at its next check.
   */
  smsRegistrationRefusal?: (tx: Tx, env: Env) => Promise<string | null>;
  /**
   * How to hang up a call the call guard must stop but cannot trace to a workspace (see
   * UntracedCall): a function that ends a call on a connection the edition controls, for example
   * its own platform account, or null when the call is not on one. The first extension that
   * answers wins. With none, the guard can only log the call: it has no key to end it with.
   */
  untracedCallHangUp?: (
    env: Env,
    call: UntracedCall,
    opts: { fetch?: typeof fetch },
  ) => ((callControlId: string) => Promise<void>) | null;
  /**
   * Whether a Telnyx connection, as a call on a shared webhook URL names it (null when Telnyx named
   * none), is one the edition shares between workspaces, for example its own platform account's
   * credential connection, now or before it moved. Asked inside the tenant transaction of the
   * workspace whose number the call shows, whose stored connection is the call's. Every
   * workspace's browser login there can show any caller id, so the call guard traces a call on it
   * only by the client state the API issued: a call it must stop is otherwise untraced (see
   * untracedCallHangUp) and recorded in no workspace. Any extension that answers true makes it
   * shared; with none, the caller id traces calls on every connection.
   */
  sharedConnection?: (tx: Tx, env: Env, connectionId: string | null) => Promise<boolean>;
  /**
   * Whether the workspace's phones should ring for an incoming call while its Desk is open, read
   * inside its tenant transaction when a voice token is issued. The provider pushes a call to the
   * phones beside a signed-in browser only when that browser asked for it at sign-in, and a phone
   * whose app cannot take such a call would ring without being answerable: an edition answers true
   * only when every phone of the workspace can. Any extension that answers true turns it on
   * (`ringPhones` in the voice token); the core has no phones and never does.
   */
  ringPhonesBesideDesk?: (tx: Tx, env: Env, orgId: string) => Promise<boolean>;
  /**
   * A Telnyx call leg the edition placed itself to ring a workspace's login for an inbound call
   * (the new leg of a transfer), read from a stored event of that leg, or null for any other leg.
   * Only the edition may place such a leg: in KNOQRA Cloud it is on a Voice API application that
   * only KNOQRA's own key reaches. So the call guard lets it through, and its events stand for the
   * inbound call it rings (events/ring-leg.ts): its answer connects that call, and its end before
   * any answer ends the caller's leg too and records the call missed. Once the call is connected,
   * the caller's own leg ends it, as for any inbound call. The first extension that answers wins;
   * with none, the guard judges every leg.
   */
  ringLeg?: (env: Env, body: unknown, opts: { fetch?: typeof fetch }) => RingLeg | null;
  /**
   * Whether a stored provider event (from a shared webhook URL) is about a call leg the edition
   * drives itself after its call ended for the core, such as a missed caller's leg answered for
   * voicemail. The core marks such an event ignored: it never applies it to a call, and never
   * parks it (a parked event reads as a backlog in the health check). The edition handles the
   * leg's other events itself.
   */
  drivenLeg?: (env: Env, body: unknown) => boolean;
  /**
   * Runs after a new inbound message is stored and committed (not a reaction, a duplicate delivery
   * or a receipt), after the realtime fan-out, for example to notify phones. Best effort: an error
   * is logged and swallowed. `hook.db`, when given, is the caller's open database, as for
   * `afterCallApplied`.
   */
  afterMessageReceived?: (env: Env, event: ReceivedMessageEvent, hook?: HookDb) => Promise<void>;
  /**
   * Checks every outbound call: inside `POST /api/v1/calls`' transaction (after consent, before
   * anything is held) and, read-only, for the dialer's preflight (lib/outbound-call-guard.ts). A refusal
   * answers 422 with its code and details and rolls everything back; an allow may return
   * `record`, run in the same transaction once the call row exists, to keep evidence with the
   * call. Every extension that sets one runs in turn; the first refusal wins.
   */
  outboundCallGuard?: OutboundCallGuard;
  /**
   * Sign-up with an invitation, after the user row exists and before any workspace is made for
   * them: accept `signUp.inviteToken` for `signUp.email` and return the organization the user
   * joined, or null when it is not a live invite for that address. When one extension returns an
   * organization, the core makes no personal workspace, points the new session at it and holds no
   * welcome email. The invitation does not confirm the address. Errors are logged and read as
   * null. With no extension, every sign-up gets its personal workspace as before.
   */
  acceptSignUpInvite?: (db: Database, signUp: SignUpInvite) => Promise<string | null>;
  /**
   * A new account's first touch (UTMs, landing page, referring site), after the user row and its
   * workspace exist: the `attribution` the sign-up form sent, cleaned (auth/sign-up-attribution.ts).
   * Only when the form sent any. Keep the first one only. Errors are logged and never fail the
   * sign-up. Anyone can type these values: use them for growth reports, never to decide anything.
   */
  recordSignUpAttribution?: (
    db: Database,
    signUp: { userId: string; attribution: SignUpAttribution },
  ) => Promise<void>;
}

/**
 * The env every handler sees: the Worker bindings plus the extensions the Worker was built with.
 * Pricing and other extension hooks are read from it (see lib/pricing.ts), so queue and cron code
 * reach them the same way as routes.
 */
export function withExtensions<E extends Env>(env: E, extensions: readonly ApiExtension[]): E {
  if (env.EXTENSIONS === extensions) return env;
  return { ...env, EXTENSIONS: extensions };
}
