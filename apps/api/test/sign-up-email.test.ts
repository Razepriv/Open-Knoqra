import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { createDb, twoFactor, user, userPrefs, verification } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { createAuth } from '../src/auth/auth';
import { afterEmailConfirmed } from '../src/auth/email-confirmed';
import type { NewsletterChange } from '../src/email/newsletter';
import type { Env } from '../src/env';
import { type ApiExtension, withExtensions } from '../src/extensions';
import {
  loggingEmailSender,
  type SentEmail,
  sentEmails,
  unconfiguredEmailSender,
} from '../src/lib/email';
import {
  api,
  authPost,
  BASE,
  cookieHeader,
  get,
  PASSWORD,
  uniqueEmail,
  withAdminDb,
} from './helpers';
import { currentCode } from './totp-helpers';

/** A name holding a word and a link, so any copy of it in a message is easy to spot. */
const CHOSEN_NAME = 'Zebulon https://claim.example.test/account';
const CHOSEN_TEXT = ['Zebulon', 'claim.example.test'];

function signUpBody(email: string, extra: Record<string, unknown> = {}) {
  return { email, password: PASSWORD, name: CHOSEN_NAME, acceptTerms: true, ...extra };
}

/** Every message sent to `email`, once at least `count` have arrived. */
async function mailTo(email: string, count = 1): Promise<SentEmail[]> {
  return vi.waitFor(() => {
    const found = sentEmails.filter((m) => m.to === email);
    if (found.length < count) throw new Error(`waiting for mail to ${email}`);
    return found;
  });
}

async function welcomeTo(email: string): Promise<SentEmail> {
  return vi.waitFor(() => {
    const found = sentEmails.find((m) => m.to === email && m.subject.startsWith('Welcome'));
    if (!found) throw new Error('no welcome email yet');
    return found;
  });
}

/** Every link in a message: the plain-text version's URLs and the HTML's href attributes. */
function linksIn(mail: SentEmail): URL[] {
  const found = new Set<string>();
  for (const match of mail.text.matchAll(/https?:\/\/[^\s<>"]+/g)) found.add(match[0]);
  for (const match of (mail.html ?? '').matchAll(/href="([^"]+)"/g)) {
    found.add((match[1] ?? '').replaceAll('&amp;', '&'));
  }
  return [...found].flatMap((href) => (URL.canParse(href) ? [new URL(href)] : []));
}

/** The link to the Desk's confirmation page in a message. */
function confirmationPage(mail: SentEmail): URL {
  const page = linksIn(mail).find(
    (url) => url.origin === BASE && url.pathname === '/confirm-email',
  );
  if (!page) throw new Error(`no link to the confirmation page in "${mail.subject}"`);
  return page;
}

/** What the page's Confirm button asks the API: verify-email with the token from the link. */
function confirmRequest(mail: SentEmail): string {
  const token = confirmationPage(mail).searchParams.get('token');
  if (!token) throw new Error('the confirmation link carries no token');
  return `/api/auth/verify-email?token=${encodeURIComponent(token)}`;
}

/** The person presses Confirm on the page the link opened. */
function pressConfirm(mail: SentEmail): Promise<Response> {
  return api(confirmRequest(mail));
}

async function emailVerifiedOf(email: string): Promise<boolean | undefined> {
  const [row] = await withAdminDb((db) =>
    db.select({ verified: user.emailVerified }).from(user).where(eq(user.email, email)),
  );
  return row?.verified;
}

/** A POST to Better Auth from a browser holding `cookie`. */
function postAs(cookie: string, path: string, body: unknown): Promise<Response> {
  return api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify(body),
  });
}

function enableTwoFactor(cookie: string): Promise<Response> {
  return postAs(cookie, '/api/auth/two-factor/enable', { password: PASSWORD });
}

/** The cookies a response sets, leaving out the ones it clears. */
function setCookies(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0] ?? '')
    .filter((c) => !c.endsWith('='))
    .join('; ');
}

async function setEmailVerified(email: string, verified: boolean): Promise<void> {
  await withAdminDb((db) =>
    db.update(user).set({ emailVerified: verified }).where(eq(user.email, email)),
  );
}

/** Whether two-factor is on for the account, and whether its first code was ever entered. */
async function twoFactorStateOf(email: string) {
  const [row] = await withAdminDb((db) =>
    db
      .select({ on: user.twoFactorEnabled, setupFinished: twoFactor.verified })
      .from(user)
      .leftJoin(twoFactor, eq(twoFactor.userId, user.id))
      .where(eq(user.email, email)),
  );
  return row;
}

async function expectEmailNotVerified(response: Response, label?: string): Promise<void> {
  expect(response.status, label).toBe(403);
  expect(((await response.json()) as { code?: string }).code, label).toBe('EMAIL_NOT_VERIFIED');
}

/** Moves an account's sign-up back in time, as for one created before the address was checked. */
async function backdate(email: string, days: number): Promise<string> {
  const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const [row] = await withAdminDb((db) =>
    db.update(user).set({ createdAt: at }).where(eq(user.email, email)).returning({ id: user.id }),
  );
  if (!row) throw new Error(`no account for ${email}`);
  return row.id;
}

/**
 * Turns a fresh account into one made by the sign-up before 2026-11-25, `hours` ago. That sign-up
 * mailed the welcome at once, sent no confirmation link and kept nothing in Better Auth's
 * verification table for the account.
 */
async function asSignedUpBeforeConfirmation(email: string, hours: number): Promise<string> {
  const at = new Date(Date.now() - hours * 60 * 60 * 1000);
  const [row] = await withAdminDb((db) =>
    db.update(user).set({ createdAt: at }).where(eq(user.email, email)).returning({ id: user.id }),
  );
  if (!row) throw new Error(`no account for ${email}`);
  const userId = row.id;
  await withAdminDb((db) => db.delete(verification).where(eq(verification.value, userId)));
  return userId;
}

function welcomesTo(email: string): SentEmail[] {
  return sentEmails.filter((m) => m.to === email && m.subject.startsWith('Welcome'));
}

async function newsletterOf(userId: string): Promise<boolean | undefined> {
  const [row] = await withAdminDb((db) =>
    db
      .select({ newsletter: userPrefs.newsletter })
      .from(userPrefs)
      .where(eq(userPrefs.userId, userId)),
  );
  return row?.newsletter;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 250));
}

describe('sign-up mail before anyone has proven the address', () => {
  it('signs the person in at once and mails only a link to the confirmation page, in fixed words', async () => {
    const email = uniqueEmail('confirm-first');
    const r = await authPost(
      '/api/auth/sign-up/email',
      signUpBody(email, { newsletter: true, callbackURL: '/Quillfeather-landing' }),
    );
    expect(r.status).toBe(200);
    // The Desk and the mobile app keep working before the address is confirmed.
    expect((await get('/api/v1/me', cookieHeader(r))).status).toBe(200);

    const mails = await mailTo(email);
    await settle();
    const all = sentEmails.filter((m) => m.to === email);
    expect(all).toHaveLength(1);
    const [mail] = mails as [SentEmail];
    for (const part of [mail.subject, mail.text, mail.html ?? '']) {
      for (const chosen of [...CHOSEN_TEXT, 'Quillfeather']) {
        expect(part).not.toContain(chosen);
      }
    }
    expect(mail.subject).toBe('Confirm your email for KNOQRA');
    expect(mail.text).toContain(`A KNOQRA account was just created with ${email}.`);
    const page = confirmationPage(mail);
    expect([...page.searchParams.keys()]).toEqual(['token']);
    expect(await emailVerifiedOf(email)).toBe(false);
  });

  it('confirms nothing when the links in the mail are fetched, only when the page asks', async () => {
    const email = uniqueEmail('link-checked');
    expect((await authPost('/api/auth/sign-up/email', signUpBody(email))).status).toBe(200);
    const [mail] = (await mailTo(email)) as [SentEmail];

    // A mail gateway that checks links fetches every one of them as the message arrives.
    const ours = linksIn(mail).filter((url) => url.origin === BASE);
    expect(ours.length).toBeGreaterThan(0);
    for (const url of ours) await api(`${url.pathname}${url.search}`, { redirect: 'manual' });
    await settle();
    expect(await emailVerifiedOf(email)).toBe(false);
    expect(sentEmails.filter((m) => m.to === email)).toHaveLength(1);

    const confirmed = await pressConfirm(mail);
    expect(confirmed.status).toBe(200);
    expect(await emailVerifiedOf(email)).toBe(true);
  });

  it('sends the welcome with the name once the address is confirmed, and only once', async () => {
    const email = uniqueEmail('confirm-welcome');
    expect((await authPost('/api/auth/sign-up/email', signUpBody(email))).status).toBe(200);
    const [confirmation] = (await mailTo(email)) as [SentEmail];

    const confirmed = await pressConfirm(confirmation);
    expect(confirmed.status).toBe(200);
    expect(((await confirmed.json()) as { status?: boolean }).status).toBe(true);
    expect(await emailVerifiedOf(email)).toBe(true);

    const welcome = await welcomeTo(email);
    expect(welcome.subject).toContain('Zebulon');
    expect(welcome.text).toContain(`Account email: ${email}`);

    expect((await pressConfirm(confirmation)).status).toBe(200);
    await settle();
    expect(
      sentEmails.filter((m) => m.to === email && m.subject.startsWith('Welcome')),
    ).toHaveLength(1);
  });

  it('mails a fresh link, in the same fixed words, when the signed-in person asks', async () => {
    const email = uniqueEmail('confirm-again');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    const cookie = cookieHeader(r);
    await mailTo(email);
    const again = await api('/api/auth/send-verification-email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, cookie },
      body: JSON.stringify({ email, callbackURL: '/Quillfeather-landing' }),
    });
    expect(again.status).toBe(200);
    const [, fresh] = (await mailTo(email, 2)) as [SentEmail, SentEmail];
    expect(fresh.subject).toBe('Confirm your email for KNOQRA');
    for (const chosen of [...CHOSEN_TEXT, 'Quillfeather']) {
      expect(fresh.text).not.toContain(chosen);
    }
    expect([...confirmationPage(fresh).searchParams.keys()]).toEqual(['token']);
  });

  it('asks an account that is not new to confirm its address, without calling it a sign-up', async () => {
    const email = uniqueEmail('older-account');
    expect((await authPost('/api/auth/sign-up/email', signUpBody(email))).status).toBe(200);
    await mailTo(email);
    await backdate(email, 3);
    // Anyone may ask for a link for any address; it goes to that address only.
    const asked = await authPost('/api/auth/send-verification-email', { email });
    expect(asked.status).toBe(200);
    const [, reminder] = (await mailTo(email, 2)) as [SentEmail, SentEmail];
    expect(reminder.subject).toBe('Confirm your email for KNOQRA');
    expect(reminder.text).not.toContain('just created');
    expect(reminder.text).toContain(`confirm that ${email} belongs to a KNOQRA account`);
    for (const chosen of CHOSEN_TEXT) expect(reminder.text).not.toContain(chosen);
    confirmationPage(reminder);
  });

  it('refuses a name that breaks the line, at sign-up and in the profile', async () => {
    for (const name of [
      'First\nSecond',
      'First\rSecond',
      'First\r\nSecond',
      'First\u0085Second',
      'First Second',
      'First Second',
    ]) {
      const r = await authPost('/api/auth/sign-up/email', {
        email: uniqueEmail('two-lines'),
        password: PASSWORD,
        name,
        acceptTerms: true,
      });
      expect(r.status, JSON.stringify(name)).toBe(400);
      // The web sign-up form keys its name-field error on this message (signUpErrorMessage).
      expect(((await r.json()) as { message?: string }).message).toMatch(/\bname\b/i);
    }

    const r = await authPost('/api/auth/sign-up/email', signUpBody(uniqueEmail('rename')));
    for (const name of ['First\nSecond', 'First Second']) {
      const patched = await api('/api/v1/me', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: cookieHeader(r) },
        body: JSON.stringify({ name }),
      });
      expect(patched.status, JSON.stringify(name)).toBe(400);
    }
  });
});

describe('one welcome per account', () => {
  it.each([
    ['two-factor setup mails it a link', true],
    ['anyone asks for a link for the address', false],
  ])(
    'sends no second welcome to an account that got one at sign-up, when %s',
    async (_, signedIn) => {
      const email = uniqueEmail('welcomed-before');
      const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
      expect(r.status).toBe(200);
      const cookie = cookieHeader(r);
      await mailTo(email);
      // Created 12 hours before confirmation came in: the old sign-up welcomed it then.
      await asSignedUpBeforeConfirmation(email, 12);

      if (signedIn) {
        // Settings, Security: turning two-factor on is refused, and the Desk mails a fresh link.
        await expectEmailNotVerified(await enableTwoFactor(cookie));
        expect((await postAs(cookie, '/api/auth/send-verification-email', { email })).status).toBe(
          200,
        );
      } else {
        expect((await authPost('/api/auth/send-verification-email', { email })).status).toBe(200);
      }
      const [, link] = (await mailTo(email, 2)) as [SentEmail, SentEmail];
      expect((await pressConfirm(link)).status).toBe(200);
      expect(await emailVerifiedOf(email)).toBe(true);
      await settle();
      expect(welcomesTo(email)).toEqual([]);
    },
  );

  it('welcomes a new account that confirms with a fresh link', async () => {
    const email = uniqueEmail('fresh-link-welcome');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    expect(r.status).toBe(200);
    await mailTo(email);
    expect(
      (await postAs(cookieHeader(r), '/api/auth/send-verification-email', { email })).status,
    ).toBe(200);
    const [first, fresh] = (await mailTo(email, 2)) as [SentEmail, SentEmail];
    expect((await pressConfirm(fresh)).status).toBe(200);
    expect((await welcomeTo(email)).subject).toContain('Zebulon');
    // The first link still works, and changes nothing now.
    expect((await pressConfirm(first)).status).toBe(200);
    await settle();
    expect(welcomesTo(email)).toHaveLength(1);
  });

  it('sends one welcome when the confirmation hook runs twice at once', async () => {
    // Better Auth's verify-email reads email_verified before it writes it, so two presses of
    // Confirm that arrive together can both run the hook. Calling it twice forces that case.
    const email = uniqueEmail('hook-twice');
    expect((await authPost('/api/auth/sign-up/email', signUpBody(email))).status).toBe(200);
    await mailTo(email);
    const [confirmed] = await withAdminDb((db) =>
      db
        .select({ id: user.id, name: user.name, email: user.email, createdAt: user.createdAt })
        .from(user)
        .where(eq(user.email, email)),
    );
    if (!confirmed) throw new Error(`no account for ${email}`);
    const outbox: SentEmail[] = [];
    const sender = {
      send: async (message: SentEmail) => {
        outbox.push(message);
      },
    };
    const background: Promise<unknown>[] = [];
    const bindings = env as unknown as Env;
    const handle = createDb(env.DATABASE_URL as string);
    try {
      await Promise.all([
        afterEmailConfirmed(bindings, handle.db, sender, confirmed, (p) => background.push(p)),
        afterEmailConfirmed(bindings, handle.db, sender, confirmed, (p) => background.push(p)),
      ]);
      await Promise.all(background);
    } finally {
      await handle.close();
    }
    expect(outbox.filter((m) => m.subject.startsWith('Welcome'))).toHaveLength(1);
  });

  it('sends no welcome when a new account confirms after a day', async () => {
    const email = uniqueEmail('late-confirm');
    expect((await authPost('/api/auth/sign-up/email', signUpBody(email))).status).toBe(200);
    const [confirmation] = (await mailTo(email)) as [SentEmail];
    await backdate(email, 1.1);
    expect((await pressConfirm(confirmation)).status).toBe(200);
    expect(await emailVerifiedOf(email)).toBe(true);
    await settle();
    expect(welcomesTo(email)).toEqual([]);
  });
});

describe('what the Desk reads to offer a confirmation link', () => {
  type MeUser = { email: string; emailConfirmationNeeded?: boolean };

  async function meUser(cookie: string, bindings?: Env): Promise<MeUser> {
    const init = { headers: { cookie } };
    let response: Response;
    if (bindings) {
      const ctx = createExecutionContext();
      response = await createApp().fetch(new Request(`${BASE}/api/v1/me`, init), bindings, ctx);
      await waitOnExecutionContext(ctx);
    } else {
      response = await get('/api/v1/me', cookie);
    }
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: { user: MeUser } }).data.user;
  }

  it('says the address needs confirming until it is confirmed', async () => {
    const email = uniqueEmail('prompt-needed');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    expect(r.status).toBe(200);
    const cookie = cookieHeader(r);
    expect(await meUser(cookie)).toMatchObject({ email, emailConfirmationNeeded: true });

    // A rename answers with the same account fields.
    const renamed = await api('/api/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Ada' }),
    });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { data: { user: MeUser } }).data.user).toEqual({
      id: expect.any(String),
      name: 'Ada',
      email,
      emailConfirmationNeeded: true,
    });

    const [confirmation] = (await mailTo(email)) as [SentEmail];
    expect((await pressConfirm(confirmation)).status).toBe(200);
    expect((await meUser(cookie)).emailConfirmationNeeded).toBe(false);
  });

  it('says so for an older account that never had a link', async () => {
    const email = uniqueEmail('prompt-older');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    await mailTo(email);
    await asSignedUpBeforeConfirmation(email, 24 * 9);
    expect((await meUser(cookieHeader(r))).emailConfirmationNeeded).toBe(true);
  });

  it.each([
    ['no mail service is set up', 'staging'],
    ['mail only goes to the log', 'development'],
  ])('never asks where %s', async (_, appEnv) => {
    // Nobody could open the link, and two-factor does not wait for it there.
    const email = uniqueEmail('prompt-no-mail');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    expect(r.status).toBe(200);
    const bindings = {
      ...env,
      APP_ENV: appEnv,
      RESEND_API_KEY: undefined,
      EMAIL_FROM: undefined,
    } as unknown as Env;
    expect(await meUser(cookieHeader(r), bindings)).toMatchObject({
      email,
      emailConfirmationNeeded: false,
    });
  });
});

describe('the mailing list waits for a confirmed address', () => {
  /** The Worker with one extension that records every newsletter change it is told about. */
  function appWithListSpy() {
    const changes: NewsletterChange[] = [];
    const spy: ApiExtension = {
      name: 'list-spy',
      newsletterChanged: async (_env, change) => {
        changes.push(change);
      },
    };
    const app = createApp([spy]);
    const bindings = withExtensions(env as unknown as Env, [spy]);
    const send = async (path: string, init?: RequestInit) => {
      const ctx = createExecutionContext();
      const response = await app.fetch(new Request(`${BASE}${path}`, init), bindings, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    };
    const postJson = (path: string, body: unknown, cookie?: string) =>
      send(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: BASE,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });
    const setNewsletter = (cookie: string, newsletter: boolean) =>
      send('/api/v1/me/prefs', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ newsletter }),
      });
    const optIns = (email: string) => changes.filter((c) => c.email === email && c.subscribed);
    return { changes, send, postJson, setNewsletter, optIns };
  }

  it('adds a sign-up opt-in to the list only after the address is confirmed', async () => {
    const { changes, send, postJson, setNewsletter, optIns } = appWithListSpy();
    const email = uniqueEmail('list-later');
    const r = await postJson('/api/auth/sign-up/email', signUpBody(email, { newsletter: true }));
    expect(r.status).toBe(200);
    expect(changes.filter((c) => c.email === email)).toEqual([]);

    // Turning it on again in Settings before confirming does not reach the list either.
    const cookie = cookieHeader(r);
    expect((await setNewsletter(cookie, false)).status).toBe(200);
    expect((await setNewsletter(cookie, true)).status).toBe(200);
    expect(optIns(email)).toEqual([]);

    const [confirmation] = (await mailTo(email)) as [SentEmail];
    expect((await send(confirmRequest(confirmation))).status).toBe(200);
    expect(optIns(email)).toEqual([
      expect.objectContaining({ email, subscribed: true, source: 'email-confirmed' }),
    ]);
    const welcome = await welcomeTo(email);
    expect(welcome.headers?.['List-Unsubscribe']).toBeTruthy();
  });

  it('passes on a Settings opt-in that waited, however old the account', async () => {
    const { send, postJson, setNewsletter, optIns } = appWithListSpy();
    const email = uniqueEmail('list-settings');
    const r = await postJson('/api/auth/sign-up/email', signUpBody(email));
    const cookie = cookieHeader(r);
    await mailTo(email);
    await backdate(email, 3);
    expect((await setNewsletter(cookie, true)).status).toBe(200);
    expect(optIns(email)).toEqual([]);

    expect((await postJson('/api/auth/send-verification-email', { email }, cookie)).status).toBe(
      200,
    );
    const [, link] = (await mailTo(email, 2)) as [SentEmail, SentEmail];
    expect((await send(confirmRequest(link))).status).toBe(200);
    expect(optIns(email)).toEqual([
      expect.objectContaining({ email, subscribed: true, source: 'email-confirmed' }),
    ]);
  });

  it('leaves the list alone when an account whose opt-in is already on it confirms its address', async () => {
    const { send, postJson, optIns } = appWithListSpy();
    const email = uniqueEmail('list-already');
    const r = await postJson('/api/auth/sign-up/email', signUpBody(email));
    const cookie = cookieHeader(r);
    await mailTo(email);
    // An account from before addresses were confirmed: its opt-in went to the list when it was
    // made, and the person may since have left the list through a link in a newsletter.
    const userId = await backdate(email, 3);
    const madeAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await withAdminDb((db) =>
      db
        .update(userPrefs)
        .set({ newsletter: true, newsletterUpdatedAt: madeAt })
        .where(eq(userPrefs.userId, userId)),
    );
    expect(await newsletterOf(userId)).toBe(true);

    expect((await postJson('/api/auth/send-verification-email', { email }, cookie)).status).toBe(
      200,
    );
    const [, link] = (await mailTo(email, 2)) as [SentEmail, SentEmail];
    expect((await send(confirmRequest(link))).status).toBe(200);
    expect(await emailVerifiedOf(email)).toBe(true);
    await settle();
    expect(optIns(email)).toEqual([]);
    expect(sentEmails.filter((m) => m.to === email && m.subject.startsWith('Welcome'))).toEqual([]);
  });

  it('drops an opt-in that waited when a password reset proves the address', async () => {
    const { changes, postJson, optIns } = appWithListSpy();
    const email = uniqueEmail('list-reset');
    const r = await postJson('/api/auth/sign-up/email', signUpBody(email, { newsletter: true }));
    expect(r.status).toBe(200);
    const userId = ((await r.json()) as { user: { id: string } }).user.id;
    await mailTo(email);

    const before = sentEmails.length;
    await postJson('/api/auth/request-password-reset', { email, redirectTo: '/reset-password' });
    const text = sentEmails.slice(before).find((m) => m.to === email)?.text ?? '';
    const token = /reset-password#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    expect(token).toBeTruthy();
    const reset = await postJson('/api/auth/reset-password', {
      token,
      newPassword: 'the-owners-new-password',
    });
    expect(reset.status).toBe(200);
    expect(await emailVerifiedOf(email)).toBe(true);

    // Whoever reset the password proved the address, not that they made the opt-in: it is
    // dropped, and Settings shows it off.
    await settle();
    expect(optIns(email)).toEqual([]);
    expect(changes.filter((c) => c.email === email)).toEqual([]);
    expect(await newsletterOf(userId)).toBe(false);
  });
});

describe('an address someone else signed up with', () => {
  it('keeps two-factor off until the address is confirmed, and a reset hands the account to the owner', async () => {
    const email = uniqueEmail('taken-over');
    const first = await authPost('/api/auth/sign-up/email', signUpBody(email));
    expect(first.status).toBe(200);
    const firstCookie = cookieHeader(first);

    // Two-factor would let whoever signed up keep the account after the owner resets the password.
    await expectEmailNotVerified(await enableTwoFactor(firstCookie));

    // The owner's own sign-up says the address is taken; the reset link goes to the owner.
    const ownerSignUp = await authPost('/api/auth/sign-up/email', {
      email,
      password: 'the-owners-own-password',
      name: 'Owner',
      acceptTerms: true,
    });
    expect(ownerSignUp.status).toBe(422);

    const before = sentEmails.length;
    await authPost('/api/auth/request-password-reset', { email, redirectTo: '/reset-password' });
    const text = sentEmails.slice(before).find((m) => m.to === email)?.text ?? '';
    const token = /reset-password#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
    expect(token).toBeTruthy();
    const reset = await authPost('/api/auth/reset-password', {
      token,
      newPassword: 'the-owners-new-password',
    });
    expect(reset.status).toBe(200);

    // Everyone else is signed out, and the owner signs in with no second step.
    expect((await get('/api/v1/me', firstCookie)).status).toBe(401);
    const owner = await authPost('/api/auth/sign-in/email', {
      email,
      password: 'the-owners-new-password',
    });
    expect(owner.status).toBe(200);
    expect(((await owner.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).not.toBe(
      true,
    );
    expect((await get('/api/v1/me', cookieHeader(owner))).status).toBe(200);
    // Opening the reset link proved the address.
    expect(await emailVerifiedOf(email)).toBe(true);
  });

  it('lets an account with a confirmed address turn on two-factor', async () => {
    const email = uniqueEmail('confirmed-2fa');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    expect(r.status).toBe(200);
    const [confirmation] = (await mailTo(email)) as [SentEmail];
    expect((await pressConfirm(confirmation)).status).toBe(200);
    // The sign-up session reads the confirmed flag from the database on its next request.
    const enable = await enableTwoFactor(cookieHeader(r));
    expect(enable.status).toBe(200);
    expect(((await enable.json()) as { totpURI?: string }).totpURI).toMatch(/^otpauth:\/\/totp\//);
  });

  it('refuses the first code of a two-factor setup begun before the address was confirmed', async () => {
    const email = uniqueEmail('setup-begun');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    expect(r.status).toBe(200);
    const cookie = cookieHeader(r);
    // An account that began setting up two-factor before setup waited for a confirmed address:
    // the authenticator secret is saved, and its first code was never entered.
    await setEmailVerified(email, true);
    const enable = await enableTwoFactor(cookie);
    expect(enable.status).toBe(200);
    const { totpURI } = (await enable.json()) as { totpURI: string };
    await setEmailVerified(email, false);
    expect(await twoFactorStateOf(email)).toEqual({ on: false, setupFinished: false });

    const finish = await postAs(cookie, '/api/auth/two-factor/verify-totp', {
      code: await currentCode(totpURI),
    });
    await expectEmailNotVerified(finish);
    for (const path of [
      '/api/auth/two-factor/verify-otp',
      '/api/auth/two-factor/verify-backup-code',
    ]) {
      await expectEmailNotVerified(await postAs(cookie, path, { code: '123456' }), path);
    }
    expect(await twoFactorStateOf(email)).toEqual({ on: false, setupFinished: false });

    // Once the address is confirmed, the same setup finishes.
    const [confirmation] = (await mailTo(email)) as [SentEmail];
    expect((await pressConfirm(confirmation)).status).toBe(200);
    const finished = await postAs(cookie, '/api/auth/two-factor/verify-totp', {
      code: await currentCode(totpURI),
    });
    expect(finished.status).toBe(200);
    expect(await twoFactorStateOf(email)).toEqual({ on: true, setupFinished: true });
  });

  it('still takes the code at sign-in for an account that has two-factor on without a confirmed address', async () => {
    const email = uniqueEmail('on-before');
    const r = await authPost('/api/auth/sign-up/email', signUpBody(email));
    expect(r.status).toBe(200);
    await setEmailVerified(email, true);
    const enable = await enableTwoFactor(cookieHeader(r));
    expect(enable.status).toBe(200);
    const { totpURI, backupCodes } = (await enable.json()) as {
      totpURI: string;
      backupCodes: string[];
    };
    const on = await postAs(cookieHeader(r), '/api/auth/two-factor/verify-totp', {
      code: await currentCode(totpURI),
    });
    expect(on.status).toBe(200);
    // An account that turned two-factor on before it waited for a confirmed address.
    await setEmailVerified(email, false);

    const passwordStep = async () => {
      const password = await authPost('/api/auth/sign-in/email', { email, password: PASSWORD });
      expect(password.status).toBe(200);
      expect(await password.json()).toMatchObject({ twoFactorRedirect: true });
      return setCookies(password);
    };
    const withCode = await postAs(await passwordStep(), '/api/auth/two-factor/verify-totp', {
      code: await currentCode(totpURI),
    });
    expect(withCode.status).toBe(200);
    expect((await get('/api/v1/me', setCookies(withCode))).status).toBe(200);

    const withBackup = await postAs(
      await passwordStep(),
      '/api/auth/two-factor/verify-backup-code',
      { code: backupCodes[0] },
    );
    expect(withBackup.status).toBe(200);
    expect((await get('/api/v1/me', setCookies(withBackup))).status).toBe(200);
  });

  it.each([
    ['no mail service is set up', unconfiguredEmailSender],
    ['mail only goes to the log', loggingEmailSender],
  ])('lets two-factor on without a confirmed address where %s', async (_, sender) => {
    // Nobody could open the link: a self-hosted deployment without Resend, or local development.
    const handle = createDb(env.DATABASE_URL as string);
    try {
      const auth = createAuth(env as unknown as Env, handle.db, { email: sender });
      const post = (path: string, body: unknown, cookie?: string) =>
        auth.handler(
          new Request(`${BASE}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: BASE,
              ...(cookie ? { cookie } : {}),
            },
            body: JSON.stringify(body),
          }),
        );
      const email = uniqueEmail('no-mail');
      const signedUp = await post('/api/auth/sign-up/email', signUpBody(email));
      expect(signedUp.status).toBe(200);
      const enable = await post(
        '/api/auth/two-factor/enable',
        { password: PASSWORD },
        cookieHeader(signedUp),
      );
      expect(enable.status).toBe(200);
      const { totpURI } = (await enable.json()) as { totpURI: string };
      const finish = await post(
        '/api/auth/two-factor/verify-totp',
        { code: await currentCode(totpURI) },
        cookieHeader(signedUp),
      );
      expect(finish.status).toBe(200);
      expect(await twoFactorStateOf(email)).toEqual({ on: true, setupFinished: true });
    } finally {
      await handle.close();
    }
  });
});
