import { oauthAccessToken, oauthConsent, oauthRefreshToken } from '@knoqra/db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { removeMember } from '../src/account/member-removal';
import { sentEmails } from '../src/lib/email';
import {
  api,
  authPost,
  BASE,
  get,
  PASSWORD,
  post,
  signIn,
  signUp,
  signUpTeammate,
  uniqueEmail,
  usNumber,
  withAdminDb,
  withAppDb,
} from './helpers';
import {
  bearer,
  connect,
  type Envelope,
  RESOURCE,
  registerClient,
  rpc,
  SCOPES,
  tool,
} from './mcp-helpers';
import { consentedThread, data, inboundWhatsApp, put, sandboxOrg } from './messaging-helpers';
import { envWith, expectLimited, fakeLimiter, send } from './rate-limit-helpers';

/**
 * When an AI agent's access ends, and what it never gets: after a password reset or a removal from
 * the workspace, message text without the messages scope, a way around an opt-out, and unlimited
 * requests.
 */

const OFFLINE = `${SCOPES.join(' ')} offline_access`;
const NEW_PASSWORD = 'test-only-new-password-123';

async function whoAmI(cookie: string) {
  const me = await data<{ user: { id: string }; organization: { id: string } }>(
    await get('/api/v1/me', cookie),
  );
  return { userId: me.user.id, orgId: me.organization.id };
}

const contactsStatus = async (token: string) =>
  (await api('/api/v1/contacts', bearer(token))).status;

function refresh(clientId: string, token: string | undefined) {
  return api('/api/auth/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: token ?? '',
      client_id: clientId,
      resource: RESOURCE,
    }).toString(),
  });
}

/** What is left of a person's approvals: consents, refresh tokens and stored access tokens. */
const grantsLeft = (userId: string) =>
  withAdminDb(async (db) => ({
    consents: (await db.select().from(oauthConsent).where(eq(oauthConsent.userId, userId))).length,
    refresh: (await db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId)))
      .length,
    access: (await db.select().from(oauthAccessToken).where(eq(oauthAccessToken.userId, userId)))
      .length,
  }));
const NONE = { consents: 0, refresh: 0, access: 0 };

async function resetPassword(email: string) {
  const before = sentEmails.length;
  await authPost('/api/auth/request-password-reset', { email, redirectTo: '/reset-password' });
  const text = sentEmails.slice(before).find((m) => m.to === email)?.text ?? '';
  const token = /reset-password#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
  const reset = await authPost('/api/auth/reset-password', { token, newPassword: NEW_PASSWORD });
  expect(reset.status).toBe(200);
}

const changePassword = (cookie: string, body: Record<string, unknown>) =>
  api('/api/auth/change-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify(body),
  });

describe('an agent after the account changes hands', () => {
  it('is cut off by a password reset, refresh token included', async () => {
    const email = uniqueEmail('agent-reset');
    const cookie = await signUp(email, 'Reset Owner');
    const { userId } = await whoAmI(cookie);
    const client = await registerClient(OFFLINE);
    const tokens = await connect(cookie, client, OFFLINE);
    expect(await contactsStatus(tokens.access_token)).toBe(200);

    await resetPassword(email);

    expect(await contactsStatus(tokens.access_token)).toBe(401);
    expect((await rpc(tokens.access_token, 'tools/list')).status).toBe(401);
    expect((await refresh(client, tokens.refresh_token)).status).toBe(400);
    expect(await grantsLeft(userId)).toEqual(NONE);
  });

  it('does not get its old token back when the person approves the same app again', async () => {
    const email = uniqueEmail('agent-again');
    const client = await registerClient();
    const old = await connect(await signUp(email, 'Again'), client);
    await resetPassword(email);
    // Tokens and approvals are stamped in whole seconds: the new approval comes a second later.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const signedIn = await authPost('/api/auth/sign-in/email', { email, password: NEW_PASSWORD });
    const cookie = signedIn.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const renewed = await connect(cookie, client);
    expect(await contactsStatus(renewed.access_token)).toBe(200);
    expect(await contactsStatus(old.access_token)).toBe(401);
  });

  it('loses its refresh token when the person removes the app, and other apps keep theirs', async () => {
    const cookie = await signUp(uniqueEmail('agent-remove'), 'Remover');
    const { userId } = await whoAmI(cookie);
    const [removed, kept] = [await registerClient(OFFLINE), await registerClient(OFFLINE)];
    const tokens = await connect(cookie, removed, OFFLINE);
    const others = await connect(cookie, kept, OFFLINE);
    const consents = (await (await get('/api/auth/oauth2/get-consents', cookie)).json()) as {
      id: string;
      clientId: string;
    }[];
    const gone = await api('/api/auth/oauth2/delete-consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, cookie },
      body: JSON.stringify({ id: consents.find((row) => row.clientId === removed)?.id }),
    });
    expect(gone.status).toBe(200);

    expect(await contactsStatus(tokens.access_token)).toBe(401);
    expect(await grantsLeft(userId)).toMatchObject({ consents: 1, refresh: 1 });
    expect((await refresh(removed, tokens.refresh_token)).status).toBe(400);
    expect((await refresh(kept, others.refresh_token)).status).toBe(200);
  });

  it('is cut off by a password change that signs the other sessions out', async () => {
    const cookie = await signUp(uniqueEmail('agent-change'), 'Changer');
    const { userId } = await whoAmI(cookie);
    const client = await registerClient(OFFLINE);
    const tokens = await connect(cookie, client, OFFLINE);

    const refused = await changePassword(cookie, {
      currentPassword: 'not-the-password-123',
      newPassword: NEW_PASSWORD,
      revokeOtherSessions: true,
    });
    expect(refused.status).toBe(400);
    expect(await contactsStatus(tokens.access_token)).toBe(200);

    const changed = await changePassword(cookie, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      revokeOtherSessions: true,
    });
    expect(changed.status).toBe(200);
    expect(await contactsStatus(tokens.access_token)).toBe(401);
    expect((await refresh(client, tokens.refresh_token)).status).toBe(400);
    expect(await grantsLeft(userId)).toEqual(NONE);
  });

  it('stays connected through a password change that keeps the other sessions', async () => {
    const cookie = await signUp(uniqueEmail('agent-keep'), 'Keeper');
    const { access_token } = await connect(cookie, await registerClient());
    const changed = await changePassword(cookie, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(changed.status).toBe(200);
    expect(await contactsStatus(access_token)).toBe(200);
  });

  it('is cut off when the account is deleted', async () => {
    const cookie = await signUp(uniqueEmail('agent-delete'), 'Leaver');
    const { userId } = await whoAmI(cookie);
    const client = await registerClient(OFFLINE);
    const tokens = await connect(cookie, client, OFFLINE);
    const deleted = await api('/api/v1/me', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(deleted.status, await deleted.clone().text()).toBeLessThan(300);
    expect(await contactsStatus(tokens.access_token)).toBe(401);
    expect((await refresh(client, tokens.refresh_token)).status).toBe(400);
    expect(await grantsLeft(userId)).toEqual(NONE);
  });

  it('is cut off with a removed member, only in that workspace, and stays off if they return', async () => {
    const owner = await whoAmI(await signUp(uniqueEmail('agent-host'), 'Host'));
    const mate = await signUpTeammate(owner.orgId);
    const client = await registerClient(OFFLINE);
    const tokens = await connect(mate.cookie, client, OFFLINE);
    expect(await contactsStatus(tokens.access_token)).toBe(200);
    // Their own workspace has its own approval, which the removal must leave alone.
    await withAdminDb((db) =>
      db.insert(oauthConsent).values({
        id: crypto.randomUUID(),
        clientId: client,
        userId: mate.userId,
        referenceId: 'another-workspace',
        scopes: ['contacts:read'],
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );

    const outcome = await withAppDb((db) =>
      removeMember(db, [], {
        orgId: owner.orgId,
        userId: mate.userId,
        reassignTo: owner.userId,
        actorUserId: owner.userId,
      }),
    );
    expect(outcome.kind).toBe('removed');
    expect(await contactsStatus(tokens.access_token)).toBe(401);
    expect((await refresh(client, tokens.refresh_token)).status).toBe(400);

    const left = await withAdminDb((db) =>
      db
        .select({ org: oauthConsent.referenceId })
        .from(oauthConsent)
        .where(and(eq(oauthConsent.userId, mate.userId), eq(oauthConsent.clientId, client))),
    );
    // The approval is gone, so a later invitation does not hand the agent its access back.
    expect(left).toEqual([{ org: 'another-workspace' }]);
  });
});

describe('message text', () => {
  it('needs the messages scope, in a contact’s history too', async () => {
    const org = await sandboxOrg('agent-texts');
    const thread = await consentedThread(org, 'whatsapp', usNumber());
    await inboundWhatsApp(org, thread, 'The code for the gate is 4411');
    type Page = { items: { kind: string; title: string; body: string | null }[] };
    const read = async (scope: string) => {
      const { access_token } = await connect(org.cookie, await registerClient(scope), scope);
      const page = await tool(access_token, 'get_contact_timeline', {
        contactId: thread.contactId,
      });
      expect(page.isError).toBe(false);
      return (page.data as Page).items;
    };

    const withoutScope = await read('contacts:read');
    expect(JSON.stringify(withoutScope)).not.toContain('4411');
    // It still sees that there was a message, and everything else.
    expect(withoutScope.find((i) => i.kind === 'message')).toMatchObject({ body: null });
    expect(withoutScope.some((i) => i.kind === 'consent')).toBe(true);

    const withScope = await read('contacts:read conversations:read');
    expect(withScope.find((i) => i.kind === 'message')?.body).toContain('4411');

    // The person's own session is untouched.
    const own = await data<Page>(
      await get(`/api/v1/contacts/${thread.contactId}/timeline`, org.cookie),
    );
    expect(own.items.find((i) => i.kind === 'message')?.body).toContain('4411');
  });
});

describe('an opt-out and an agent', () => {
  it.each(['opted_out', 'granted'])(
    'cannot be left behind by changing the number of a contact with consent %s',
    async (status) => {
      const cookie = await signUp(uniqueEmail('agent-optout'), 'Opt Out');
      const { access_token } = await connect(cookie, await registerClient());
      const phone = usNumber();
      const contact = await data<{ id: string }>(
        await post('/api/v1/contacts', cookie, { displayName: 'Stop Please', phone }),
      );
      const recorded = await put(`/api/v1/contacts/${contact.id}/permissions/manual_call`, cookie, {
        status,
      });
      expect(recorded.status).toBe(200);

      const moved = await tool(access_token, 'update_contact', {
        contactId: contact.id,
        phone: usNumber(),
      });
      expect(moved.isError).toBe(true);
      const added = await tool(access_token, 'import_contacts', {
        rows: [{ displayName: 'Fresh Lead', phone }],
      });
      expect(added.data).toMatchObject({ created: 0, skipped: 1 });
      const check = await data<{ to: string; decision: { reason: string } }>(
        await get(`/api/v1/calls/preflight?to=${encodeURIComponent(phone)}`, cookie),
      );
      expect(check.decision.reason).toBe(status);

      // Other fields stay editable, the same number sent back is no change, and a person may
      // still correct the number.
      const renamed = await tool(access_token, 'update_contact', {
        contactId: contact.id,
        phone,
        company: 'Acme',
      });
      expect(renamed.data).toMatchObject({ company: 'Acme', phoneE164: phone });
      const byHand = await api(`/api/v1/contacts/${contact.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ phone: usNumber() }),
      });
      expect(byHand.status).toBe(200);
    },
  );

  it('does not stop an agent correcting a number with nothing recorded', async () => {
    const cookie = await signUp(uniqueEmail('agent-fixnum'), 'Fix Number');
    const { access_token } = await connect(cookie, await registerClient());
    const contact = await data<{ id: string }>(
      await post('/api/v1/contacts', cookie, { displayName: 'Typo', phone: usNumber() }),
    );
    const next = usNumber();
    const moved = await tool(access_token, 'update_contact', {
      contactId: contact.id,
      phone: next,
    });
    expect(moved.data).toMatchObject({ phoneE164: next });
  });
});

describe('the agent rate limit', () => {
  const ping = (token: string): RequestInit =>
    bearer(token, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

  it('counts per connection and answers 429 with Retry-After', async () => {
    const email = uniqueEmail('agent-limit');
    const cookie = await signUp(email, 'Limited');
    const { userId, orgId } = await whoAmI(cookie);
    const client = await registerClient();
    const { access_token } = await connect(cookie, client);
    const other = await connect(await signIn(email), await registerClient());
    const limiter = fakeLimiter(2);
    const target = envWith({ RL_VOICE_TOKEN: limiter.binding });

    expect((await send('/api/mcp', ping(access_token), target)).response.status).toBe(200);
    expect((await send('/api/mcp', ping(access_token), target)).response.status).toBe(200);
    await expectLimited((await send('/api/mcp', ping(access_token), target)).response);
    // Another app of the same person has its own count.
    expect((await send('/api/mcp', ping(other.access_token), target)).response.status).toBe(200);
    expect(limiter.keys[0]).toBe(`agent:mcp:${orgId}:${userId}:${client}`);
  });

  it('counts per workspace across everyone’s apps', async () => {
    const cookie = await signUp(uniqueEmail('agent-limit-org'), 'Limited Org');
    const { orgId } = await whoAmI(cookie);
    const mate = await signUpTeammate(orgId);
    const one = await connect(cookie, await registerClient());
    const two = await connect(mate.cookie, await registerClient());
    const limiter = fakeLimiter(1);
    const target = envWith({ RL_MESSAGE_SEND: limiter.binding });
    expect((await send('/api/mcp', ping(one.access_token), target)).response.status).toBe(200);
    await expectLimited((await send('/api/mcp', ping(two.access_token), target)).response);
    expect(new Set(limiter.keys)).toEqual(new Set([`agent:mcp:${orgId}`]));
  });

  it('covers the same token used straight on the API, and not the person’s own requests', async () => {
    const cookie = await signUp(uniqueEmail('agent-limit-api'), 'Limited API');
    const { access_token } = await connect(cookie, await registerClient());
    const target = envWith({ RL_VOICE_TOKEN: fakeLimiter(1).binding });
    expect((await send('/api/v1/contacts', bearer(access_token), target)).response.status).toBe(
      200,
    );
    await expectLimited((await send('/api/v1/contacts', bearer(access_token), target)).response);
    const own = { headers: { cookie } };
    expect((await send('/api/v1/contacts', own, target)).response.status).toBe(200);
  });
});

describe('a call placed from a dial list', () => {
  type Item = { id: string; callId: string | null; contact: { id: string } };
  type Next = { item: Item | null };
  const codeOf = async (r: Response) => ((await r.json()) as Envelope<unknown>).error?.code;

  async function runningList(label: string) {
    const cookie = await signUp(uniqueEmail(label), 'List Runner');
    const contactIds: string[] = [];
    for (const displayName of ['First', 'Second']) {
      const c = await data<{ id: string }>(
        await post('/api/v1/contacts', cookie, { displayName, phone: usNumber() }),
      );
      contactIds.push(c.id);
    }
    const { id } = await data<{ id: string }>(
      await post('/api/v1/dial-sessions', cookie, { contactIds }),
    );
    const next = async () =>
      (await data<Next>(await post(`/api/v1/dial-sessions/${id}/next`, cookie, {}))).item as Item;
    const complete = (itemId: string, body: Record<string, unknown>) =>
      post(`/api/v1/dial-sessions/${id}/items/${itemId}/complete`, cookie, body);
    const dial = (body: Record<string, unknown>) =>
      post('/api/v1/calls', cookie, {
        reviewConfirmed: true,
        idempotencyKey: crypto.randomUUID(),
        ...body,
      });
    const hangUp = async (callId: string) =>
      expect((await post(`/api/v1/calls/${callId}/cancel`, cookie, {})).status).toBe(200);
    const items = async () =>
      (await data<{ items: Item[] }>(await get(`/api/v1/dial-sessions/${id}`, cookie))).items;
    return { cookie, id, contactIds, next, complete, dial, hangUp, items };
  }

  it('is bound to its item by the server, and only that call can finish the item', async () => {
    const list = await runningList('dial-bind');
    const first = await list.next();
    const placed = await list.dial({ contactId: first.contact.id, dialItemId: first.id });
    expect(placed.status, await placed.clone().text()).toBe(201);
    const { call } = await data<{ call: { id: string } }>(placed);
    // A reload gets the item back with its call.
    expect(await list.next()).toMatchObject({ id: first.id, callId: call.id });
    await list.hangUp(call.id);
    expect((await list.complete(first.id, { status: 'done', callId: call.id })).status).toBe(200);

    // The first contact's call cannot be put down to the second.
    const second = await list.next();
    expect(second.id).not.toBe(first.id);
    const wrong = await list.complete(second.id, { status: 'done', callId: call.id });
    expect(wrong.status).toBe(409);
    expect(await codeOf(wrong)).toBe('invalid_state');
    expect((await list.items()).map((i) => i.callId)).toEqual([call.id, null]);
  });

  it('refuses to start for another contact, a finished item or someone else’s list', async () => {
    const list = await runningList('dial-refuse');
    const first = await list.next();
    const otherContact = list.contactIds.find((c) => c !== first.contact.id);
    expect((await list.dial({ contactId: otherContact, dialItemId: first.id })).status).toBe(409);
    const waiting = (await list.items()).find((i) => i.id !== first.id);
    expect((await list.dial({ contactId: otherContact, dialItemId: waiting?.id })).status).toBe(
      409,
    );
    expect((await list.complete(first.id, { status: 'skipped' })).status).toBe(200);
    expect((await list.dial({ contactId: first.contact.id, dialItemId: first.id })).status).toBe(
      409,
    );

    const { orgId } = await whoAmI(list.cookie);
    const mate = await signUpTeammate(orgId);
    const second = await list.next();
    const stolen = await post('/api/v1/calls', mate.cookie, {
      contactId: second.contact.id,
      dialItemId: second.id,
      reviewConfirmed: true,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(stolen.status).toBe(409);
    // Nothing was placed: the line is free for the real call.
    expect((await list.dial({ contactId: second.contact.id, dialItemId: second.id })).status).toBe(
      201,
    );
  });
});
