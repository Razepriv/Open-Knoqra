import { env } from 'cloudflare:workers';
import { auditEvent, call, ledgerEntry, withTenant } from '@knoqra/db';
import {
  type AuthorizedWhatsAppReaction,
  FakeProvider,
  type MessagingProvider,
} from '@knoqra/providers';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import type { AppEnv } from '../src/lib/context';
import { ErrorEnvelope } from '../src/lib/envelope';
import { addressGroup, clientIp, RULES } from '../src/lib/rate-limit';
import {
  api,
  BASE,
  get,
  post,
  signUp,
  signUpTeammate,
  TEST_TELNYX_API_KEY,
  uniqueEmail,
  withAdminDb,
  withAppDb,
} from './helpers';
import {
  consentedThread,
  data,
  inboundWhatsApp,
  type MessagingOrg,
  sandboxOrg,
} from './messaging-helpers';
import {
  brokenLimiter,
  type Envelope,
  envWith,
  expectLimited,
  fakeLimiter,
  send,
} from './rate-limit-helpers';

type User = { cookie: string; orgId: string; userId: string };

const PHONE = '+12025550131';

function authInit(ip: string | undefined, body: unknown, extra: Record<string, string> = {}) {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: BASE,
      ...(ip === undefined ? {} : { 'cf-connecting-ip': ip }),
      ...extra,
    },
    body: JSON.stringify(body),
  } satisfies RequestInit;
}

function userInit(cookie: string, body: unknown = {}) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  } satisfies RequestInit;
}

const wrongSignIn = { email: 'nobody-rate-limit@example.test', password: 'not-the-password-12' };

async function newUser(label: string): Promise<User> {
  const cookie = await signUp(uniqueEmail(label));
  const body = (await (await get('/api/v1/me', cookie)).json()) as Envelope<{
    organization: { id: string };
    user: { id: string };
  }>;
  const orgId = body.data?.organization.id;
  const userId = body.data?.user.id;
  if (!orgId || !userId) throw new Error('no active organization');
  return { cookie, orgId, userId };
}

let logs: string[] = [];

beforeAll(() => {
  expect(env.RL_AUTH).toBeUndefined();
});

afterEach(() => {
  vi.restoreAllMocks();
  logs = [];
});

function captureLogs(): void {
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    logs.push(String(line));
  });
}

describe('clientIp', () => {
  it.each([
    [{ 'cf-connecting-ip': '198.51.100.7' }, '198.51.100.7'],
    [{ 'cf-connecting-ip': '2001:db8::1' }, '2001:db8::1'],
    [{}, 'unknown'],
    [{ 'x-forwarded-for': '198.51.100.8' }, 'unknown'],
    [{ 'x-real-ip': '198.51.100.9', 'true-client-ip': '198.51.100.10' }, 'unknown'],
    [{ 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '198.51.100.8' }, '198.51.100.7'],
  ])('reads %j as %s', (headers, ip) => {
    expect(clientIp(new Headers(headers))).toBe(ip);
  });
});

describe('addressGroup', () => {
  it.each([
    ['198.51.100.7', '198.51.100.7'],
    ['unknown', 'unknown'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:0000:0000:0000:0001', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['[2001:db8:1:2::1]', '2001:db8:1:2::/64'],
    ['::ffff:198.51.100.7', '198.51.100.7'],
    ['::ffff:c633:6407', '198.51.100.7'],
    ['64:ff9b::198.51.100.7', '64:ff9b:0:0::/64'],
    ['2001:db8::1::2', '2001:db8::1::2'],
    ['2001:db8:1:2:3:4:5:6:7', '2001:db8:1:2:3:4:5:6:7'],
    ['2001:DB8:zz::1', '2001:db8:zz::1'],
    ['::ffff:300.1.1.1', '::ffff:300.1.1.1'],
  ])('groups %s as %s', (ip, group) => {
    expect(addressGroup(ip)).toBe(group);
  });
});

describe('auth rate limit', () => {
  it('allows 10 sign-ins from one cf-connecting-ip and limits the 11th, before any database work', async () => {
    captureLogs();
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    const ip = '198.51.100.21';
    for (let i = 0; i < 10; i += 1) {
      const allowed = await send('/api/auth/sign-in/email', authInit(ip, wrongSignIn), target);
      expect(allowed.response.status).not.toBe(429);
      // Positive control: an allowed attempt opens the request's database handle.
      expect(allowed.backgroundTasks).toBeGreaterThanOrEqual(1);
    }
    const eleventh = await send('/api/auth/sign-in/email', authInit(ip, wrongSignIn), target);
    await expectLimited(eleventh.response);
    expect(eleventh.backgroundTasks).toBe(0);
    expect(limiter.keys[0]).toBe(`auth:sign-in/email:${ip}`);

    const hit = logs.filter((line) => line.includes('rate_limit.hit'));
    expect(hit).toHaveLength(1);
    expect(JSON.parse(hit[0] ?? '{}')).toMatchObject({
      level: 'warn',
      rule: 'auth',
      route: '/api/auth/sign-in/email',
    });
    expect(hit[0]).not.toContain(ip);
    expect(hit[0]).not.toContain('auth:sign-in');
  });

  it('ignores x-forwarded-for: varying it does not reset the count', async () => {
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    const ip = '198.51.100.22';
    for (let i = 0; i < 10; i += 1) {
      const init = authInit(ip, wrongSignIn, { 'x-forwarded-for': `192.0.2.${i + 1}` });
      expect((await send('/api/auth/sign-in/email', init, target)).response.status).not.toBe(429);
    }
    const init = authInit(ip, wrongSignIn, { 'x-forwarded-for': '192.0.2.99' });
    await expectLimited((await send('/api/auth/sign-in/email', init, target)).response);
  });

  it('counts an IPv6 /64 together, whatever the spelling, and not another /64', async () => {
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    const spellings = [
      '2001:db8:1:2::1',
      '2001:db8:1:2:0:0:0:1',
      '2001:0db8:0001:0002:0000:0000:0000:0001',
      '2001:db8:1:2:ffff:1:2:3',
    ];
    for (let i = 0; i < 10; i += 1) {
      const init = authInit(spellings[i % spellings.length], wrongSignIn);
      expect((await send('/api/auth/sign-in/email', init, target)).response.status).not.toBe(429);
    }
    const sameSubnet = authInit('2001:db8:1:2:abcd::9', wrongSignIn);
    await expectLimited((await send('/api/auth/sign-in/email', sameSubnet, target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set(['auth:sign-in/email:2001:db8:1:2::/64']));

    const otherSubnet = authInit('2001:db8:1:3::1', wrongSignIn);
    const other = await send('/api/auth/sign-in/email', otherSubnet, target);
    expect(other.response.status).not.toBe(429);
  });

  it('counts per address: another cf-connecting-ip is not limited', async () => {
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    for (let i = 0; i < 11; i += 1) {
      await send('/api/auth/sign-in/email', authInit('198.51.100.23', wrongSignIn), target);
    }
    const other = await send(
      '/api/auth/sign-in/email',
      authInit('198.51.100.24', wrongSignIn),
      target,
    );
    expect(other.response.status).not.toBe(429);
  });

  it('counts across isolates: two env objects sharing one namespace count together', async () => {
    const shared = fakeLimiter(10);
    const first = envWith({ RL_AUTH: shared.binding });
    const second = envWith({ RL_AUTH: shared.binding });
    const ip = '198.51.100.25';
    for (let i = 0; i < 10; i += 1) {
      const target = i % 2 === 0 ? first : second;
      expect(
        (await send('/api/auth/sign-in/email', authInit(ip, wrongSignIn), target)).response.status,
      ).not.toBe(429);
    }
    await expectLimited(
      (await send('/api/auth/sign-in/email', authInit(ip, wrongSignIn), second)).response,
    );
  });

  it.each([
    ['/api/auth/sign-up/email', 'sign-up/email'],
    ['/api/auth/request-password-reset', 'request-password-reset'],
    ['/api/auth/reset-password', 'reset-password'],
    ['/api/auth/send-verification-email', 'send-verification-email'],
    ['/api/auth/two-factor/verify-totp', 'two-factor/verify-totp'],
    ['/api/auth/two-factor/verify-backup-code', 'two-factor/verify-backup-code'],
    ['/api/auth/two-factor/verify-otp', 'two-factor/verify-otp'],
  ])('limits %s at the 11th attempt', async (path, route) => {
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    const ip = '198.51.100.26';
    for (let i = 0; i < 10; i += 1) {
      expect((await send(path, authInit(ip, {}), target)).response.status).not.toBe(429);
    }
    await expectLimited((await send(path, authInit(ip, {}), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`auth:${route}:${ip}`]));
  });

  it('keeps separate counts per route for one address', async () => {
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    const ip = '198.51.100.27';
    for (let i = 0; i < 11; i += 1) {
      await send('/api/auth/sign-in/email', authInit(ip, wrongSignIn), target);
    }
    const reset = await send('/api/auth/request-password-reset', authInit(ip, {}), target);
    expect(reset.response.status).not.toBe(429);
  });

  it('leaves no unlimited spelling of a limited path', async () => {
    const target = envWith({ RL_AUTH: fakeLimiter(10).binding });
    const ip = '198.51.100.28';
    for (let i = 0; i < 10; i += 1) {
      await send('/api/auth/sign-in/email', authInit(ip, wrongSignIn), target);
    }
    // Better Auth answers these spellings with 404, so they cannot be used to dodge the limit.
    for (const path of [
      '/api/auth/sign-in/email/',
      '/api/auth//sign-in/email',
      '/api/auth/SIGN-IN/email',
      '/api/auth/sign-in%2Femail',
    ]) {
      const { response } = await send(path, authInit(ip, wrongSignIn), target);
      expect(response.status, path).toBe(404);
    }
    const withQuery = await send('/api/auth/sign-in/email?x=1', authInit(ip, wrongSignIn), target);
    await expectLimited(withQuery.response);
  });

  it('does not limit other auth routes such as get-session', async () => {
    const limiter = fakeLimiter(0);
    const target = envWith({ RL_AUTH: limiter.binding });
    const { response } = await send('/api/auth/get-session', { method: 'GET' }, target);
    expect(response.status).not.toBe(429);
    expect(limiter.keys).toEqual([]);
  });

  it('keys a request without cf-connecting-ip as unknown', async () => {
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_AUTH: limiter.binding });
    await send('/api/auth/sign-in/email', authInit(undefined, wrongSignIn), target);
    expect(limiter.keys).toEqual(['auth:sign-in/email:unknown']);
  });

  it('fails open when the binding throws, and logs no address', async () => {
    captureLogs();
    const target = envWith({ RL_AUTH: brokenLimiter });
    const ip = '198.51.100.29';
    const { response } = await send('/api/auth/sign-in/email', authInit(ip, wrongSignIn), target);
    expect(response.status).toBe(401);
    const warn = logs.filter((line) => line.includes('rate_limit.unavailable'));
    expect(warn).toHaveLength(1);
    expect(JSON.parse(warn[0] ?? '{}')).toMatchObject({ level: 'warn', rule: 'auth' });
    expect(logs.join('\n')).not.toContain(ip);
  });

  it('does nothing without bindings: 30 sign-ins from one address get no 429', async () => {
    const target = env as unknown as Env;
    for (let i = 0; i < 30; i += 1) {
      const { response } = await send(
        '/api/auth/sign-in/email',
        authInit('198.51.100.30', wrongSignIn),
        target,
      );
      expect(response.status).not.toBe(429);
    }
  });
});

const dialsIn = (orgId: string) =>
  withAppDb((db) => withTenant(db, orgId, (tx) => tx.select().from(call)));
const reservesIn = async (orgId: string) =>
  (await withAppDb((db) => withTenant(db, orgId, (tx) => tx.select().from(ledgerEntry)))).filter(
    (e) => e.kind === 'reserve',
  );
const lockHolder = (userId: string) =>
  env.USER_CALL_LOCK.get(env.USER_CALL_LOCK.idFromName(userId)).current();

async function grantedContact(u: User, phone: string): Promise<string> {
  const created = (await (
    await post('/api/v1/contacts', u.cookie, { displayName: 'Rate Limited', phone })
  ).json()) as Envelope<{ id: string }>;
  const id = created.data?.id;
  if (!id) throw new Error('contact not created');
  const r = await api(`/api/v1/contacts/${id}/permissions/manual_call`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: u.cookie },
    body: JSON.stringify({ status: 'granted' }),
  });
  expect(r.status).toBe(200);
  return id;
}

describe('dial rate limit', () => {
  it('limits the 11th dial or answer by one user, and the limited dial creates nothing', async () => {
    const u = await newUser('rl-dial');
    const contactId = await grantedContact(u, PHONE);
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_DIAL: limiter.binding });
    for (let i = 0; i < 10; i += 1) {
      // Invalid bodies and unknown calls still count: the limit runs before the handler.
      const path = i % 2 === 0 ? '/api/v1/calls' : `/api/v1/calls/cl_${'0'.repeat(32)}/answer`;
      const { response } = await send(path, userInit(u.cookie, {}), target);
      expect(response.status).not.toBe(429);
    }
    const eleventh = await send(
      '/api/v1/calls',
      userInit(u.cookie, { contactId, idempotencyKey: `rl-${crypto.randomUUID()}` }),
      target,
    );
    await expectLimited(eleventh.response);
    expect(new Set(limiter.keys)).toEqual(new Set([`dial:${u.userId}`]));
    expect(await dialsIn(u.orgId)).toEqual([]);
    expect(await reservesIn(u.orgId)).toEqual([]);
    expect(await lockHolder(u.userId)).toBeNull();

    const other = await newUser('rl-dial-other');
    const otherContact = await grantedContact(other, PHONE);
    const allowed = await send(
      '/api/v1/calls',
      userInit(other.cookie, {
        contactId: otherContact,
        idempotencyKey: `rl-${crypto.randomUUID()}`,
      }),
      target,
    );
    expect(allowed.response.status).toBe(201);
  });
});

describe('voice token rate limit', () => {
  it('limits the 21st token for one user', async () => {
    const u = await newUser('rl-token');
    const limiter = fakeLimiter(20);
    const target = envWith({ RL_VOICE_TOKEN: limiter.binding });
    for (let i = 0; i < 20; i += 1) {
      const { response } = await send('/api/v1/voice/token', userInit(u.cookie), target);
      expect(response.status).toBe(200);
    }
    await expectLimited((await send('/api/v1/voice/token', userInit(u.cookie), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`token:${u.userId}`]));
  });

  it('fails open when the binding throws, and logs no user id', async () => {
    const u = await newUser('rl-token-broken');
    captureLogs();
    const target = envWith({ RL_VOICE_TOKEN: brokenLimiter });
    const { response } = await send('/api/v1/voice/token', userInit(u.cookie), target);
    expect(response.status).toBe(200);
    const warn = logs.filter((line) => line.includes('rate_limit.unavailable'));
    expect(warn).toHaveLength(1);
    expect(JSON.parse(warn[0] ?? '{}')).toMatchObject({
      level: 'warn',
      rule: 'voice_token',
      route: '/api/v1/voice/token',
    });
    const all = logs.join('\n');
    expect(all).not.toContain(u.userId);
    expect(all).not.toContain(u.orgId);
  });
});

function reactionPath(messageId: string): string {
  return `/api/v1/messages/${messageId}/reaction`;
}

function reactionInit(org: MessagingOrg, emoji: string) {
  return {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: org.cookie },
    body: JSON.stringify({ emoji }),
  } satisfies RequestInit;
}

describe('message send rate limit', () => {
  it('limits the 31st send in one organization, teammates included, and not other organizations', async () => {
    const u = await newUser('rl-send');
    const mate = await signUpTeammate(u.orgId);
    const limiter = fakeLimiter(30);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    const path = `/api/v1/conversations/cv_${'0'.repeat(32)}/messages`;
    for (let i = 0; i < 30; i += 1) {
      const cookie = i % 2 === 0 ? u.cookie : mate.cookie;
      const { response } = await send(path, userInit(cookie, {}), target);
      expect(response.status).not.toBe(429);
    }
    await expectLimited((await send(path, userInit(mate.cookie, {}), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`send:${u.orgId}`]));

    const other = await newUser('rl-send-other');
    const allowed = await send(path, userInit(other.cookie, {}), target);
    expect(allowed.response.status).not.toBe(429);
  });

  it('takes nothing from the send limit for a reaction that is refused', async () => {
    const org = await sandboxOrg('rl-react-refused');
    const inbound = await inboundWhatsApp(org, await consentedThread(org, 'whatsapp'));
    // The workspace's sends are used up: a refused reaction still gets its own answer.
    const limiter = fakeLimiter(0);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    const unknown = await send(
      reactionPath(`mg_${'0'.repeat(32)}`),
      reactionInit(org, '👍'),
      target,
    );
    expect(unknown.response.status).toBe(404);
    const text = await send(reactionPath(inbound.id), reactionInit(org, 'ok'), target);
    expect(text.response.status).toBe(422);
    // The sandbox provider cannot send reactions, so sending is not available.
    const paused = await send(reactionPath(inbound.id), reactionInit(org, '👍'), target);
    expect(paused.response.status).toBe(422);
    expect(limiter.keys).toEqual([]);
  });

  it('takes one from the send limit for each reaction sent, and refuses one once sends are used up', async () => {
    const org = await sandboxOrg('rl-react-sent');
    const inbound = await inboundWhatsApp(org, await consentedThread(org, 'whatsapp'));
    const sent: AuthorizedWhatsAppReaction[] = [];
    // A provider that can send reactions, for this test only.
    const fakeProvider = FakeProvider.prototype as MessagingProvider;
    fakeProvider.sendWhatsAppReaction = async (input) => {
      sent.push(input);
      return {
        providerMessageId: `fake_msg_${crypto.randomUUID().replaceAll('-', '')}`,
        state: 'queued',
      };
    };
    try {
      const limiter = fakeLimiter(2);
      const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
      const path = reactionPath(inbound.id);
      expect((await send(path, reactionInit(org, '👍'), target)).response.status).toBe(200);
      // The same reaction again sends nothing, so it takes nothing.
      expect((await send(path, reactionInit(org, '👍'), target)).response.status).toBe(200);
      expect(limiter.keys).toEqual([`send:${org.orgId}`]);
      // Reactions and sends share the count: this send takes the last one.
      const sendPath = `/api/v1/conversations/cv_${'0'.repeat(32)}/messages`;
      expect((await send(sendPath, userInit(org.cookie, {}), target)).response.status).not.toBe(
        429,
      );

      await expectLimited((await send(path, reactionInit(org, '❤️'), target)).response);
      await expectLimited((await send(sendPath, userInit(org.cookie, {}), target)).response);
      // The refused reaction reached nobody and changed nothing.
      expect(sent.map((r) => r.emoji)).toEqual(['👍']);
      const message = await data<{ reactions: unknown[] }>(
        await get(`/api/v1/messages/${inbound.id}`, org.cookie),
      );
      expect(message.reactions).toEqual([{ emoji: '👍', direction: 'outbound', status: 'sent' }]);
      const audits = await withAdminDb((db) =>
        db
          .select()
          .from(auditEvent)
          .where(and(eq(auditEvent.entityId, inbound.id), eq(auditEvent.action, 'reaction.send'))),
      );
      expect(audits).toHaveLength(1);
    } finally {
      Reflect.deleteProperty(fakeProvider, 'sendWhatsAppReaction');
    }
  });

  it('does not limit reading messages', async () => {
    const u = await newUser('rl-send-read');
    const limiter = fakeLimiter(0);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    const path = `/api/v1/conversations/cv_${'0'.repeat(32)}/messages`;
    const { response } = await send(path, { headers: { cookie: u.cookie } }, target);
    expect(response.status).not.toBe(429);
    expect(limiter.keys).toEqual([]);
  });
});

describe('attachment upload rate limit', () => {
  const path = `/api/v1/conversations/cv_${'0'.repeat(32)}/attachments`;
  const uploadInit = (cookie: string) =>
    ({
      method: 'POST',
      headers: { cookie, 'content-type': 'image/png', 'content-length': '4' },
      body: new Uint8Array([1, 2, 3, 4]),
    }) satisfies RequestInit;

  it('limits the 11th upload for one user', async () => {
    const u = await newUser('rl-upload-user');
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_DIAL: limiter.binding });
    for (let i = 0; i < 10; i += 1) {
      const { response } = await send(path, uploadInit(u.cookie), target);
      expect(response.status).not.toBe(429);
    }
    await expectLimited((await send(path, uploadInit(u.cookie), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`upload:user:${u.userId}`]));
  });

  it('limits the 31st upload in one organization, teammates included, and not other organizations', async () => {
    const u = await newUser('rl-upload-org');
    const mate = await signUpTeammate(u.orgId);
    const limiter = fakeLimiter(30);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    for (let i = 0; i < 30; i += 1) {
      const cookie = i % 2 === 0 ? u.cookie : mate.cookie;
      const { response } = await send(path, uploadInit(cookie), target);
      expect(response.status).not.toBe(429);
    }
    await expectLimited((await send(path, uploadInit(mate.cookie), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`upload:org:${u.orgId}`]));

    const other = await newUser('rl-upload-other');
    const allowed = await send(path, uploadInit(other.cookie), target);
    expect(allowed.response.status).not.toBe(429);
  });
});

describe('numbers sync rate limit', () => {
  const SYNC = '/api/v1/numbers/sync';
  const REFRESH = '/api/v1/messaging/channels/refresh';

  it('limits the 11th sync or channel refresh in one workspace, and not other workspaces', async () => {
    const u = await newUser('rl-sync');
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_DIAL: limiter.binding });
    for (let i = 0; i < 10; i += 1) {
      // Both routes read the provider's number list: they share one count.
      const { response } = await send(i % 2 === 0 ? SYNC : REFRESH, userInit(u.cookie), target);
      expect(response.status).not.toBe(429);
    }
    await expectLimited((await send(SYNC, userInit(u.cookie), target)).response);
    await expectLimited((await send(REFRESH, userInit(u.cookie), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`numbers-sync:${u.orgId}`]));

    const other = await newUser('rl-sync-other');
    const allowed = await send(SYNC, userInit(other.cookie), target);
    expect(allowed.response.status).not.toBe(429);
  });

  it('does not limit reading the numbers or the channels', async () => {
    const u = await newUser('rl-sync-read');
    const limiter = fakeLimiter(0);
    const target = envWith({ RL_DIAL: limiter.binding });
    for (const path of ['/api/v1/numbers', '/api/v1/messaging/channels']) {
      const { response } = await send(path, { headers: { cookie: u.cookie } }, target);
      expect(response.status).toBe(200);
    }
    expect(limiter.keys).toEqual([]);
  });
});

describe('connection save rate limit', () => {
  const CONNECTOR = '/api/v1/connectors/telnyx';
  const VOICE = '/api/v1/voice/connection';
  const putInit = (cookie: string, body: unknown = {}) =>
    ({
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    }) satisfies RequestInit;
  const telnyxBody = {
    apiKey: TEST_TELNYX_API_KEY,
    connectionId: 'test-connection',
    callerIdE164: '+12025550132',
  };

  it('limits the 11th Telnyx connection save in one workspace, and not other workspaces', async () => {
    const u = await newUser('rl-connect');
    const mate = await signUpTeammate(u.orgId);
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_DIAL: limiter.binding });
    for (let i = 0; i < 10; i += 1) {
      // Both routes check a caller-supplied key with Telnyx: they share one count per workspace,
      // and an invalid body still counts, since the limit runs before the handler.
      const cookie = i % 3 === 0 ? mate.cookie : u.cookie;
      const { response } = await send(i % 2 === 0 ? CONNECTOR : VOICE, putInit(cookie), target);
      expect(response.status).not.toBe(429);
    }
    // A limited save never reaches Telnyx.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    await expectLimited((await send(CONNECTOR, putInit(u.cookie, telnyxBody), target)).response);
    await expectLimited((await send(VOICE, putInit(mate.cookie, telnyxBody), target)).response);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(new Set(limiter.keys)).toEqual(new Set([`connection-save:${u.orgId}`]));

    const other = await newUser('rl-connect-other');
    const allowed = await send(CONNECTOR, putInit(other.cookie), target);
    expect(allowed.response.status).not.toBe(429);
  });

  it('does not limit reading or removing the connection', async () => {
    const u = await newUser('rl-connect-read');
    const limiter = fakeLimiter(0);
    const target = envWith({ RL_DIAL: limiter.binding });
    for (const path of ['/api/v1/connectors', VOICE]) {
      const { response } = await send(path, { headers: { cookie: u.cookie } }, target);
      expect(response.status).toBe(200);
    }
    const removed = await send(VOICE, { method: 'DELETE', headers: { cookie: u.cookie } }, target);
    expect(removed.response.status).toBe(204);
    expect(limiter.keys).toEqual([]);
  });
});

describe('number search, purchase and assign rate limits', () => {
  const SEARCH = '/api/v1/numbers/available?areaCode=202';
  const QUOTE = '/api/v1/numbers/quotes';
  const PURCHASE = '/api/v1/numbers/purchase';
  const assignPath = () => `/api/v1/numbers/pn_${crypto.randomUUID().replaceAll('-', '')}`;
  const assignInit = (cookie: string) =>
    ({
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ assignedUse: 'calls' }),
    }) satisfies RequestInit;
  const assignAudits = (orgId: string) =>
    withAdminDb((db) =>
      db
        .select()
        .from(auditEvent)
        .where(and(eq(auditEvent.organizationId, orgId), eq(auditEvent.action, 'numbers.assign'))),
    );

  it('limits the 21st search or quote in one workspace, and not other workspaces', async () => {
    const u = await newUser('rl-number-search');
    const limiter = fakeLimiter(20);
    const target = envWith({ RL_VOICE_TOKEN: limiter.binding });
    for (let i = 0; i < 20; i += 1) {
      // Both ask the provider about numbers: they share one count. Without a provider each answers
      // 409, and still counts, since the limit runs before the handler.
      const { response } =
        i % 2 === 0
          ? await send(SEARCH, { headers: { cookie: u.cookie } }, target)
          : await send(QUOTE, userInit(u.cookie, { e164: '+12025550199' }), target);
      expect(response.status).not.toBe(429);
    }
    await expectLimited((await send(SEARCH, { headers: { cookie: u.cookie } }, target)).response);
    await expectLimited(
      (await send(QUOTE, userInit(u.cookie, { e164: '+12025550199' }), target)).response,
    );
    expect(new Set(limiter.keys)).toEqual(new Set([`numbers-search:${u.orgId}`]));

    const other = await newUser('rl-number-search-other');
    const allowed = await send(SEARCH, { headers: { cookie: other.cookie } }, target);
    expect(allowed.response.status).not.toBe(429);
  });

  it('limits the 11th purchase in one workspace, and not other workspaces', async () => {
    const u = await newUser('rl-number-purchase');
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_DIAL: limiter.binding });
    for (let i = 0; i < 10; i += 1) {
      const { response } = await send(PURCHASE, userInit(u.cookie, {}), target);
      expect(response.status).not.toBe(429);
    }
    await expectLimited((await send(PURCHASE, userInit(u.cookie, {}), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`number-purchase:${u.orgId}`]));

    const other = await newUser('rl-number-purchase-other');
    const allowed = await send(PURCHASE, userInit(other.cookie, {}), target);
    expect(allowed.response.status).not.toBe(429);
  });

  it('limits the 31st assignment in one workspace, teammates included, before the handler', async () => {
    const u = await newUser('rl-number-assign');
    const mate = await signUpTeammate(u.orgId);
    const limiter = fakeLimiter(30);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    for (let i = 0; i < 30; i += 1) {
      // No such number (the owner) or no right to assign (the teammate): each writes an audit row.
      const cookie = i % 3 === 0 ? mate.cookie : u.cookie;
      const { response } = await send(assignPath(), assignInit(cookie), target);
      expect(response.status).not.toBe(429);
    }
    expect(await assignAudits(u.orgId)).toHaveLength(30);
    await expectLimited((await send(assignPath(), assignInit(u.cookie), target)).response);
    await expectLimited((await send(assignPath(), assignInit(mate.cookie), target)).response);
    // A limited assignment does no work: no audit row.
    expect(await assignAudits(u.orgId)).toHaveLength(30);
    expect(new Set(limiter.keys)).toEqual(new Set([`numbers-assign:${u.orgId}`]));

    const other = await newUser('rl-number-assign-other');
    const allowed = await send(assignPath(), assignInit(other.cookie), target);
    expect(allowed.response.status).toBe(404);
  });
});

describe('usage rate limits', () => {
  const REFRESH = '/api/v1/usage/balance/refresh';
  const LEDGER = '/api/v1/usage/ledger?limit=200';

  it('limits the 11th balance refresh in one workspace, and not other workspaces', async () => {
    const u = await newUser('rl-balance');
    const limiter = fakeLimiter(10);
    const target = envWith({ RL_DIAL: limiter.binding });
    const refreshAudits = () =>
      withAdminDb((db) =>
        db
          .select()
          .from(auditEvent)
          .where(
            and(
              eq(auditEvent.organizationId, u.orgId),
              eq(auditEvent.action, 'usage.balance.refresh'),
            ),
          ),
      );
    for (let i = 0; i < 10; i += 1) {
      const { response } = await send(REFRESH, userInit(u.cookie), target);
      expect(response.status).toBe(200);
    }
    expect(await refreshAudits()).toHaveLength(10);
    await expectLimited((await send(REFRESH, userInit(u.cookie), target)).response);
    // A limited refresh does no work: it polls nothing and writes no audit row.
    expect(await refreshAudits()).toHaveLength(10);
    expect(new Set(limiter.keys)).toEqual(new Set([`balance-refresh:${u.orgId}`]));

    const other = await newUser('rl-balance-other');
    const allowed = await send(REFRESH, userInit(other.cookie), target);
    expect(allowed.response.status).toBe(200);
  });

  it('limits the 31st ledger page in one workspace, teammates included, and not other workspaces', async () => {
    const u = await newUser('rl-ledger');
    const mate = await signUpTeammate(u.orgId);
    const limiter = fakeLimiter(30);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    for (let i = 0; i < 30; i += 1) {
      // The Usage table's pages and the CSV export's (200 rows each) share one count.
      const cookie = i % 2 === 0 ? u.cookie : mate.cookie;
      const { response } = await send(LEDGER, { headers: { cookie } }, target);
      expect(response.status).toBe(200);
    }
    await expectLimited((await send(LEDGER, { headers: { cookie: u.cookie } }, target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`usage-ledger:${u.orgId}`]));

    const other = await newUser('rl-ledger-other');
    const allowed = await send(LEDGER, { headers: { cookie: other.cookie } }, target);
    expect(allowed.response.status).toBe(200);
  });

  it('does not limit the numbers list, the orders, the balance or the summary', async () => {
    const u = await newUser('rl-usage-read');
    const limiters = [fakeLimiter(0), fakeLimiter(0), fakeLimiter(0)] as const;
    const [dial, token, sends] = limiters;
    const target = envWith({
      RL_DIAL: dial.binding,
      RL_VOICE_TOKEN: token.binding,
      RL_MESSAGE_SEND: sends.binding,
    });
    for (const path of [
      '/api/v1/numbers',
      '/api/v1/numbers/orders',
      '/api/v1/usage/balance',
      '/api/v1/usage/summary?from=2026-11-01&to=2026-11-30',
    ]) {
      const { response } = await send(path, { headers: { cookie: u.cookie } }, target);
      expect(response.status, path).toBe(200);
    }
    for (const limiter of limiters) expect(limiter.keys).toEqual([]);
  });
});

describe('session-free token pages', () => {
  const at = (path: string) =>
    ({
      req: {
        path,
        raw: new Request(`${BASE}${path}`, { headers: { 'cf-connecting-ip': '203.0.113.7' } }),
      },
    }) as unknown as Context<AppEnv>;

  it('keys by address group only, so every token shares one bucket', () => {
    expect(RULES.public_token.key(at('/api/invite/aaaa'))).toBe('token-page:203.0.113.7');
    expect(RULES.public_token.key(at('/api/invite/bbbb'))).toBe(
      RULES.public_token.key(at('/api/invite/aaaa')),
    );
  });

  it('keys invitation sending per user', () => {
    const as = (userId: string) =>
      ({
        var: { tenant: { userId, orgId: 'org_x', role: 'owner' } },
      }) as unknown as Context<AppEnv>;
    expect(RULES.invite_send.key(as('user_a'))).toBe('invite:user_a');
  });

  it('lets editions answer seats_full, invite_invalid and seat_lapsed', () => {
    for (const code of ['seats_full', 'invite_invalid', 'seat_lapsed']) {
      expect(ErrorEnvelope.safeParse({ data: null, error: { code, message: 'x' } }).success).toBe(
        true,
      );
    }
  });
});

describe('message search rate limit', () => {
  const SEARCH = '/api/v1/search/messages?q=invoice';
  const getInit = (cookie: string) =>
    ({ method: 'GET', headers: { cookie } }) satisfies RequestInit;

  it('limits the 31st search by one person, and not a teammate or another workspace', async () => {
    const u = await newUser('rl-search');
    const limiter = fakeLimiter(30);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    for (let i = 0; i < 30; i += 1) {
      const { response } = await send(SEARCH, getInit(u.cookie), target);
      expect(response.status).toBe(200);
    }
    await expectLimited((await send(SEARCH, getInit(u.cookie), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`message-search:${u.orgId}:${u.userId}`]));

    const mate = await signUpTeammate(u.orgId);
    expect((await send(SEARCH, getInit(mate.cookie), target)).response.status).toBe(200);
    const other = await newUser('rl-search-other');
    expect((await send(SEARCH, getInit(other.cookie), target)).response.status).toBe(200);
  });
});
