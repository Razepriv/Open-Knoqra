import type { Context, MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';
import { routePath } from 'hono/route';
import type { Env } from '../env';
import type { AppEnv } from './context';
import { fail } from './envelope';
import { logger } from './logger';

/**
 * Durable rate limits: Workers Rate Limiting bindings, counted per Cloudflare location across every
 * isolate of the Worker. The bindings exist only in the staging and production env blocks of
 * wrangler.jsonc. Where one is absent (local dev, tests) its rule lets every request through.
 * Better Auth's own in-memory limiter stays on in deployed environments as defence in depth, but it
 * counts per isolate only: these bindings are the limit that holds.
 */
export interface RateLimitRule {
  name:
    | 'auth'
    | 'account_delete'
    | 'secret_check'
    | 'dial'
    | 'voice_token'
    | 'message_send'
    | 'message_search'
    | 'upload_user'
    | 'upload_org'
    | 'device_register'
    | 'numbers_sync'
    | 'numbers_search'
    | 'number_purchase'
    | 'numbers_assign'
    | 'template_write'
    | 'balance_refresh'
    | 'usage_ledger'
    | 'connection_save'
    | 'public_token'
    | 'invite_send'
    | 'web_link_user'
    | 'web_link_address'
    | 'agent_grant'
    | 'agent_org';
  binding: (env: Env) => RateLimit | undefined;
  key: (c: Context<AppEnv>) => string;
}

/** Retry-After for every limited response. The bindings count in 60 second periods. */
export const RETRY_AFTER_SECONDS = '60';
export const LIMITED_MESSAGE = 'Too many requests. Wait a minute and try again.';

/** Better Auth's mount point (`basePath` in auth/auth.ts). */
export const AUTH_BASE_PATH = '/api/auth';

/**
 * Better Auth 1.7.28 POST endpoints that guess or spend a secret, or send an email, rate limited per
 * client address. There is no `/forget-password` endpoint in this version (only the email-otp
 * plugin's, which is not installed). `/two-factor/verify-otp` is registered by the two-factor
 * plugin even without an OTP sender, so it is limited like the other verify paths.
 * `/send-verification-email` mails a fresh confirmation link. `/passkey/verify-authentication`
 * checks a passkey's signature and signs in.
 */
export const RATE_LIMITED_AUTH_ROUTES = [
  'sign-in/email',
  'sign-up/email',
  'request-password-reset',
  'reset-password',
  'send-verification-email',
  'two-factor/verify-totp',
  'two-factor/verify-backup-code',
  'two-factor/verify-otp',
  'passkey/verify-authentication',
  // An AI agent registering itself as an OAuth client (auth/mcp-oauth.ts): open to anyone.
  'oauth2/register',
] as const;

/**
 * Better Auth GET endpoints that anyone may call and that write a row each time: a passkey
 * sign-in's challenge, kept until the answer comes back. Rate limited per client address like the
 * POST endpoints above.
 */
export const RATE_LIMITED_AUTH_GET_ROUTES = ['passkey/generate-authenticate-options'] as const;

/**
 * Better Auth 1.7.28 POST endpoints that check the account password or a two-factor code for a
 * signed-in user. Each also takes from one count per user (`secret_check`), so a stolen session
 * cannot be used to guess the password or a code from many addresses: Better Auth's own limiter
 * counts per isolate and address only. The verify paths are in RATE_LIMITED_AUTH_ROUTES too; while
 * signing in there is no session yet, so only their per-address count applies.
 * `/change-email` is not listed: it checks no password and is off here (no `user.changeEmail`).
 * `/passkey/confirm-password` is the password typed again before adding a passkey (auth/passkeys.ts).
 * `/two-factor/get-totp-uri` is not listed: it is blocked (BLOCKED_TWO_FACTOR_PATHS in auth/auth.ts).
 * `POST /api/v1/me/two-factor/step-up` takes from the same count (app.ts).
 */
export const SESSION_SECRET_ROUTES = [
  'verify-password',
  'change-password',
  'passkey/confirm-password',
  'two-factor/enable',
  'two-factor/disable',
  'two-factor/generate-backup-codes',
  'two-factor/verify-totp',
  'two-factor/verify-backup-code',
  'two-factor/verify-otp',
] as const;

/**
 * Better Auth paths (as its hooks see them) that email the address in the request body: a reset
 * link, the link that confirms a new account's address, or a fresh confirmation link. Without a
 * session, `/send-verification-email` mails any unconfirmed account named in the body; with one,
 * Better Auth refuses any address but the session's own. Besides the per-address count of
 * RULES.auth, each request takes from one count per recipient (`recipientAllowed`), so requests
 * from many client addresses cannot flood one inbox or spend the shared email quota on it.
 */
export const AUTH_MAIL_PATHS: readonly string[] = [
  '/request-password-reset',
  '/sign-up/email',
  '/send-verification-email',
];

/**
 * The client address for rate limiting. Only `cf-connecting-ip`: Cloudflare sets it on every
 * request and clients cannot override it, unlike `x-forwarded-for`, `x-real-ip` or
 * `true-client-ip`. It is missing only outside Cloudflare (local dev, tests).
 */
export function clientIp(headers: Headers): string {
  return headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

const HEXTETS = 8;
const PREFIX_HEXTETS = 4;
const HEXTET = /^[0-9a-f]{1,4}$/;
const DOTTED_QUAD = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** `a.b.c.d` as two hextets, or undefined when it is not a dotted quad. */
function quadToHextets(quad: string): [number, number] | undefined {
  const octets = DOTTED_QUAD.exec(quad)?.slice(1).map(Number);
  if (!octets || octets.some((o) => o > 255)) return undefined;
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  return [(a << 8) | b, (c << 8) | d];
}

/** One side of a `::`: its hextets, a dotted-quad tail included, or undefined if malformed. */
function parseHextets(half: string | undefined): number[] | undefined {
  if (!half) return [];
  const parts = half.split(':');
  const last = parts.at(-1) ?? '';
  const tail = last.includes('.') ? quadToHextets(last) : undefined;
  if (last.includes('.') && !tail) return undefined;
  const head = tail ? parts.slice(0, -1) : parts;
  if (!head.every((p) => HEXTET.test(p))) return undefined;
  return [...head.map((p) => Number.parseInt(p, 16)), ...(tail ?? [])];
}

/** The eight hextets of an IPv6 address, with `::` expanded, or undefined if malformed. */
function expandIpv6(address: string): number[] | undefined {
  const halves = address.toLowerCase().split('::');
  if (halves.length > 2) return undefined;
  const left = parseHextets(halves[0]);
  const right = parseHextets(halves[1]);
  if (!left || !right) return undefined;
  const missing = HEXTETS - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** `::ffff:a.b.c.d`, an IPv4 client seen through IPv6, as `a.b.c.d`. */
function mappedIpv4(hextets: number[]): string | undefined {
  const mapped = hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff;
  if (!mapped) return undefined;
  const [hi = 0, lo = 0] = hextets.slice(6);
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
}

/**
 * The address group the auth limit counts: an IPv4 address as is, an IPv6 address as its /64
 * (`2001:db8:1:2::/64`). One IPv6 host usually holds a whole /64, so keying on the full address
 * would give every guess a fresh bucket; Better Auth's own limiter groups IPv6 the same way. An
 * IPv4-mapped address counts as its IPv4 address. Anything unparseable is used as is, lowercased.
 */
export function addressGroup(ip: string): string {
  if (!ip.includes(':')) return ip;
  const hextets = expandIpv6(ip.replace(/^\[|\]$/g, '').replace(/%.*$/, ''));
  if (!hextets) return ip.toLowerCase();
  const prefix = hextets.slice(0, PREFIX_HEXTETS).map((h) => h.toString(16));
  return mappedIpv4(hextets) ?? `${prefix.join(':')}::/64`;
}

/** The auth route a request is for, such as `sign-in/email`. */
function authRoute(c: Context<AppEnv>): string {
  return c.req.path.slice(AUTH_BASE_PATH.length + 1);
}

/** The AI agent making this request: the agent rules run only once its token was checked. */
function agentOf(c: Context<AppEnv>) {
  if (!c.var.agent) throw new Error('agent rate limit without an agent');
  return c.var.agent;
}

/** Whether an agent's request came to the MCP endpoint or to an API route. */
const agentSurface = (c: Context<AppEnv>) => (c.req.path.startsWith('/api/v1/') ? 'api' : 'mcp');

/** The rules from the M2b rate limit table. Limits and periods live in wrangler.jsonc. */
export const RULES: Record<RateLimitRule['name'], RateLimitRule> = {
  auth: {
    name: 'auth',
    binding: (env) => env.RL_AUTH,
    key: (c) => `auth:${authRoute(c)}:${addressGroup(clientIp(c.req.raw.headers))}`,
  },
  // Account deletion checks the password: limited per user like the sign-in guesses, on the same
  // binding, so a stolen session cannot be used to guess the password.
  account_delete: {
    name: 'account_delete',
    binding: (env) => env.RL_AUTH,
    key: (c) => `account-delete:${c.var.tenant.userId}`,
  },
  // The password and two-factor code checks of SESSION_SECRET_ROUTES: one count per user for all
  // of them together, on the auth binding, whatever address each check comes from. Every session
  // of the user shares it. `sessionSecretLimit` sets the session it reads.
  secret_check: {
    name: 'secret_check',
    binding: (env) => env.RL_AUTH,
    key: (c) => `secret-check:${c.var.session.user.id}`,
  },
  dial: {
    name: 'dial',
    binding: (env) => env.RL_DIAL,
    key: (c) => `dial:${c.var.tenant.userId}`,
  },
  voice_token: {
    name: 'voice_token',
    binding: (env) => env.RL_VOICE_TOKEN,
    key: (c) => `token:${c.var.tenant.userId}`,
  },
  // Message sends and WhatsApp reactions, together: both are messages to the provider. A send
  // takes from it before its handler runs; a reaction only once it is about to go to the provider
  // (messaging/reactions.ts), so a refused or unchanged reaction takes nothing.
  message_send: {
    name: 'message_send',
    binding: (env) => env.RL_MESSAGE_SEND,
    key: (c) => `send:${c.var.tenant.orgId}`,
  },
  // Searching message text (routes/message-search.ts) reads the workspace's message index: per
  // person in the workspace, on the send binding (30 a minute) under its own key. The app and the
  // Desk wait for a pause in typing before they ask.
  message_search: {
    name: 'message_search',
    binding: (env) => env.RL_MESSAGE_SEND,
    key: (c) => `message-search:${c.var.tenant.orgId}:${c.var.tenant.userId}`,
  },
  // File uploads (routes/media.ts) reuse two bindings under their own keys, so a deployment needs
  // no new namespace: per user on the dial binding (10 a minute), per workspace on the send binding
  // (30 a minute, as many as it may send).
  upload_user: {
    name: 'upload_user',
    binding: (env) => env.RL_DIAL,
    key: (c) => `upload:user:${c.var.tenant.userId}`,
  },
  upload_org: {
    name: 'upload_org',
    binding: (env) => env.RL_MESSAGE_SEND,
    key: (c) => `upload:org:${c.var.tenant.orgId}`,
  },
  // A phone registering for push (an edition's device route): per user, on the voice token's
  // binding (20 a minute) under its own key.
  device_register: {
    name: 'device_register',
    binding: (env) => env.RL_VOICE_TOKEN,
    key: (c) => `device:${c.var.tenant.userId}`,
  },
  // A session-free page with a secret in its path (an edition's invitation page): counted per
  // address group only, never per path, so guesses at other secrets share one bucket.
  public_token: {
    name: 'public_token',
    binding: (env) => env.RL_AUTH,
    key: (c) => `token-page:${addressGroup(clientIp(c.req.raw.headers))}`,
  },
  // An edition's invitation emails: per user, on the voice token's binding (20 a minute) under
  // its own key. The edition also caps invitations per workspace per day.
  invite_send: {
    name: 'invite_send',
    binding: (env) => env.RL_VOICE_TOKEN,
    key: (c) => `invite:${c.var.tenant.userId}`,
  },
  // A numbers sync or a messaging channels refresh reads the provider account's numbers: per
  // workspace, both routes together, on the dial binding (10 a minute) under its own key.
  numbers_sync: {
    name: 'numbers_sync',
    binding: (env) => env.RL_DIAL,
    key: (c) => `numbers-sync:${c.var.tenant.orgId}`,
  },
  // Searching for numbers to buy and confirming one's price both ask the provider: per workspace,
  // the routes together (an edition's own search and quote routes too), on the voice token's
  // binding (20 a minute) under its own key.
  numbers_search: {
    name: 'numbers_search',
    binding: (env) => env.RL_VOICE_TOKEN,
    key: (c) => `numbers-search:${c.var.tenant.orgId}`,
  },
  // Buying a number orders it from the provider and charges the wallet: per workspace (an
  // edition's own purchase route too), on the dial binding (10 a minute) under its own key. A
  // replay of an earlier purchase counts as well.
  number_purchase: {
    name: 'number_purchase',
    binding: (env) => env.RL_DIAL,
    key: (c) => `number-purchase:${c.var.tenant.orgId}`,
  },
  // Choosing what a number is used for writes the number and an audit row each time: per workspace,
  // on the send binding (30 a minute) under its own key.
  numbers_assign: {
    name: 'numbers_assign',
    binding: (env) => env.RL_MESSAGE_SEND,
    key: (c) => `numbers-assign:${c.var.tenant.orgId}`,
  },
  // Submitting or changing a WhatsApp template, and adding the starters, each call the provider
  // account the workspace's numbers sit on: per person in the workspace, the routes together, on the
  // dial binding (10 a minute) under its own key. Deleting is not in it. The daily cap in
  // messaging/template-submit.ts is the real limit; this keeps a burst from reaching the provider
  // before it counts.
  template_write: {
    name: 'template_write',
    binding: (env) => env.RL_DIAL,
    key: (c) => `template-write:${c.var.tenant.orgId}:${c.var.tenant.userId}`,
  },
  // A balance refresh reads the provider account's balance now: per workspace, on the dial binding
  // (10 a minute) under its own key.
  balance_refresh: {
    name: 'balance_refresh',
    binding: (env) => env.RL_DIAL,
    key: (c) => `balance-refresh:${c.var.tenant.orgId}`,
  },
  // Ledger pages with running balances, the Usage table's and the CSV export's (which pages through
  // every row, 200 at a time, and waits out a 429): per workspace, on the send binding (30 a minute)
  // under its own key.
  usage_ledger: {
    name: 'usage_ledger',
    binding: (env) => env.RL_MESSAGE_SEND,
    key: (c) => `usage-ledger:${c.var.tenant.orgId}`,
  },
  // Saving a Telnyx connection (the connector or the voice route) asks Telnyx with the key the
  // caller typed, so without a limit the save would be a free key checker: per workspace, both
  // routes together, on the dial binding (10 a minute, plenty for a real setup) under its own key.
  connection_save: {
    name: 'connection_save',
    binding: (env) => env.RL_DIAL,
    key: (c) => `connection-save:${c.var.tenant.orgId}`,
  },
  // A sign-in link to the Desk emailed to the signed-in user (an edition's route): it sends mail
  // and makes a one-time credential, so it counts like the auth routes that email, on the auth
  // binding (10 a minute) under its own keys. Per user, whatever address asks, and per client
  // address group, whoever asks.
  web_link_user: {
    name: 'web_link_user',
    binding: (env) => env.RL_AUTH,
    key: (c) => `web-link:user:${c.var.tenant.userId}`,
  },
  web_link_address: {
    name: 'web_link_address',
    binding: (env) => env.RL_AUTH,
    key: (c) => `web-link:address:${addressGroup(clientIp(c.req.raw.headers))}`,
  },
  // An AI agent's requests (`agentLimited`): per approval (one person's one app in one workspace)
  // on the voice token's binding (20 a minute), and per workspace, everyone's apps together, on the
  // send binding (30 a minute), each under its own keys. The MCP endpoint and the API routes count
  // apart: one tool call is a request to each.
  agent_grant: {
    name: 'agent_grant',
    binding: (env) => env.RL_VOICE_TOKEN,
    key: (c) => {
      const { orgId, userId, clientId } = agentOf(c);
      return `agent:${agentSurface(c)}:${orgId}:${userId}:${clientId}`;
    },
  },
  agent_org: {
    name: 'agent_org',
    binding: (env) => env.RL_MESSAGE_SEND,
    key: (c) => `agent:${agentSurface(c)}:${agentOf(c).orgId}`,
  },
};

/** True when the request may go on. Fails open: a binding error never blocks a request. */
async function allowed(
  rule: string,
  binding: RateLimit,
  key: string,
  route: string,
): Promise<boolean> {
  try {
    return (await binding.limit({ key })).success;
  } catch {
    // The key holds an address or an id, so it is never logged; neither is the error text.
    logger.warn('rate_limit.unavailable', { rule, route });
    return true;
  }
}

/**
 * The per-recipient count key: a hash of the address as Better Auth matches it (lowercased), so
 * every spelling counts together and the key never holds the address itself.
 */
async function recipientKey(email: string): Promise<string> {
  const bytes = new TextEncoder().encode(email.toLowerCase());
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `auth-mail:${Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Takes one from the count of the address an auth route is about to email (AUTH_MAIL_PATHS), on the
 * auth binding under its own key. Every request counts, whether or not the address has an account,
 * so a refusal reveals nothing. Resolves false once the address is over its limit; fails open and
 * logs like the middleware, never the address.
 */
export async function recipientAllowed(env: Env, email: string, route: string): Promise<boolean> {
  const binding = env.RL_AUTH;
  if (!binding) return true;
  if (await allowed('auth_mail', binding, await recipientKey(email), route)) return true;
  logger.warn('rate_limit.hit', { rule: 'auth_mail', route });
  return false;
}

/** The 429 `rate_limited` answer of every limit, with its Retry-After. */
export function limitedResponse(c: Context<AppEnv>) {
  c.header('Retry-After', RETRY_AFTER_SECONDS);
  return fail(c, 429, 'rate_limited', LIMITED_MESSAGE);
}

/** Better Auth's two-factor code once ten wrong codes in a row locked the account's codes. */
const TWO_FACTOR_LOCKED = 'ACCOUNT_TEMPORARILY_LOCKED';
/**
 * How long that lock lasts. auth/auth.ts passes it to the two-factor plugin (`accountLockout`), so
 * the lock and the wait this file answers with cannot drift apart.
 */
export const TWO_FACTOR_LOCK_SECONDS = 15 * 60;
/**
 * How many wrong codes in a row set that lock (Better Auth's default, stated so the account
 * deletion check in account/second-factor.ts counts to the same number).
 */
export const TWO_FACTOR_MAX_FAILED_CODES = 10;
export const TWO_FACTOR_LOCKED_MESSAGE = `Too many wrong codes. Wait ${TWO_FACTOR_LOCK_SECONDS / 60} minutes and try again.`;

/**
 * Gives every 429 under `/api/auth` the shape of every other limit: the `rate_limited` envelope
 * with Retry-After. Better Auth would answer its own in-memory limiter with `{ message }` and an
 * X-Retry-After header, and a limit decided inside its hooks (the per-recipient mail count) or its
 * two-factor lock in its error shape. The two-factor lock keeps its own wait, 15 minutes. Runs
 * outside every other `/api/auth` middleware, so it sees each of their answers too.
 */
export const authLimitedShape: MiddlewareHandler<AppEnv> = createMiddleware<AppEnv>(
  async (c, next) => {
    await next();
    if (c.res.status !== 429) return;
    const answered = (await c.res
      .clone()
      .json()
      .catch(() => null)) as { code?: unknown } | null;
    const locked = answered?.code === TWO_FACTOR_LOCKED;
    // Replaced whole, so none of the first answer's headers (X-Retry-After) carry over.
    c.res = undefined;
    c.res = c.json(
      {
        data: null,
        error: {
          code: 'rate_limited',
          message: locked ? TWO_FACTOR_LOCKED_MESSAGE : LIMITED_MESSAGE,
        },
      },
      429,
      { 'Retry-After': locked ? String(TWO_FACTOR_LOCK_SECONDS) : RETRY_AFTER_SECONDS },
    );
  },
);

/**
 * Takes one from the rule's key for this request, for a route that knows only inside its handler
 * whether the request spends the limit at all. Resolves false once the key is over its limit (the
 * caller then answers with `limitedResponse`). Fails open and logs like the middleware.
 */
export function limitTaker(c: Context<AppEnv>, rule: RateLimitRule): () => Promise<boolean> {
  const binding = rule.binding(c.env);
  if (!binding) return async () => true;
  const key = rule.key(c);
  const route = routePath(c);
  return async () => {
    if (await allowed(rule.name, binding, key, route)) return true;
    logger.warn('rate_limit.hit', { rule: rule.name, route });
    return false;
  };
}

/**
 * Takes one from both counts of the AI agent making this request (`c.var.agent` must be set). True
 * when either is over its limit: the caller answers with `limitedResponse`. The approval's own
 * count goes first, so an app over its limit does not use up the workspace's.
 */
export async function agentLimited(c: Context<AppEnv>): Promise<boolean> {
  if (!(await limitTaker(c, RULES.agent_grant)())) return true;
  return !(await limitTaker(c, RULES.agent_org)());
}

/**
 * Answers 429 `rate_limited` once the rule's key is over its limit. Logs the rule and the route
 * pattern only, never the key, address or user id. Runs before the handler, so a limited request
 * does no work.
 */
export function rateLimit(rule: RateLimitRule): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    if (await limitTaker(c, rule)()) return next();
    return limitedResponse(c);
  });
}

/**
 * The per-user limit of SESSION_SECRET_ROUTES (requires `requestDb` and `requestAuth`). Reads the
 * session as Better Auth will. Without one nothing is taken: Better Auth answers 401, or, for a code
 * entered while signing in, the per-address count of RULES.auth applies.
 */
export const sessionSecretLimit: MiddlewareHandler<AppEnv> = createMiddleware<AppEnv>(
  async (c, next) => {
    if (!RULES.secret_check.binding(c.env)) return next();
    const current = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
    if (!current) return next();
    c.set('session', current);
    if (await limitTaker(c, RULES.secret_check)()) return next();
    return limitedResponse(c);
  },
);
