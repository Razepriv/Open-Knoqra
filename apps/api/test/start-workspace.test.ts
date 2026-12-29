import { member } from '@knoqra/db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  api,
  BASE,
  cookieHeader,
  get,
  PASSWORD,
  signIn,
  signUp,
  uniqueEmail,
  withAdminDb,
} from './helpers';

type MeBody = { data: { organization: { id: string }; user: { id: string } } };
const meOf = async (cookie: string) =>
  ((await (await get('/api/v1/me', cookie)).json()) as MeBody).data;

function setActive(cookie: string, organizationId: string): Promise<Response> {
  return api('/api/auth/organization/set-active', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ organizationId }),
  });
}

/** A sign-in as a phone sends it: Better Auth's Expo client adds `expo-origin`. */
async function appSignIn(email: string, headers: Record<string, string> = {}): Promise<string> {
  const r = await api('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'expo-origin': 'knoqra://', ...headers },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  if (r.status !== 200) throw new Error(`app sign-in failed: ${r.status} ${await r.text()}`);
  return cookieHeader(r);
}

/** A user with a personal workspace who also joined a team and chose it on the Desk. */
async function memberWhoChoseTheTeam(label: string) {
  const host = await meOf(await signUp(uniqueEmail(`${label}-host`), 'Host'));
  const email = uniqueEmail(`${label}-mate`);
  const mateCookie = await signUp(email, 'Mate');
  const mate = await meOf(mateCookie);
  await withAdminDb((db) =>
    db.insert(member).values({
      id: `m-${crypto.randomUUID()}`,
      organizationId: host.organization.id,
      userId: mate.user.id,
      role: 'member',
      createdAt: new Date(),
    }),
  );
  expect((await setActive(mateCookie, host.organization.id)).status).toBe(200);
  return { email, team: host.organization.id, personal: mate.organization.id };
}

describe('the workspace a new session starts in', () => {
  it('stays the oldest for an app build that cannot switch, whatever the Desk chose', async () => {
    const { email, personal } = await memberWhoChoseTheTeam('start-oldapp');
    expect((await meOf(await appSignIn(email))).organization.id).toBe(personal);
    // Nor does a request that says nothing about where it comes from return to the team.
    const bare = await api('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(bare.status).toBe(200);
    expect((await meOf(cookieHeader(bare))).organization.id).toBe(personal);
  });

  it('returns an app build that can switch to the workspace chosen on the Desk', async () => {
    const { email, team } = await memberWhoChoseTheTeam('start-newapp');
    const cookie = await appSignIn(email, { 'x-knoqra-workspace-switch': '1' });
    expect((await meOf(cookie)).organization.id).toBe(team);
  });

  it('is the one the user last chose; without that membership, the oldest', async () => {
    const host = await meOf(await signUp(uniqueEmail('start-host'), 'Host'));
    const email = uniqueEmail('start-mate');
    const mateCookie = await signUp(email, 'Mate');
    const mate = await meOf(mateCookie);
    const personal = mate.organization.id;
    await withAdminDb((db) =>
      db.insert(member).values({
        id: `m-${crypto.randomUUID()}`,
        organizationId: host.organization.id,
        userId: mate.user.id,
        role: 'member',
        createdAt: new Date(),
      }),
    );
    expect((await setActive(mateCookie, host.organization.id)).status).toBe(200);

    const fresh = await signIn(email);
    expect((await meOf(fresh)).organization.id).toBe(host.organization.id);

    await withAdminDb((db) =>
      db
        .delete(member)
        .where(
          and(eq(member.organizationId, host.organization.id), eq(member.userId, mate.user.id)),
        ),
    );
    const after = await signIn(email);
    expect((await meOf(after)).organization.id).toBe(personal);
  });
});
