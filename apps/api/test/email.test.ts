import { env } from 'cloudflare:workers';
import { createDb } from '@knoqra/db';
import { describe, expect, it, vi } from 'vitest';
import { createAuth } from '../src/auth/auth';
import {
  EmailSendError,
  type EmailSender,
  emailSenderFor,
  inMemoryEmailSender,
  loggingEmailSender,
  reachesInbox,
  resendEmailSender,
  unconfiguredEmailSender,
} from '../src/lib/email';
import { BASE, PASSWORD, signUp, uniqueEmail } from './helpers';

const LINK = 'https://x/reset?token=SECRET';

describe('resendEmailSender', () => {
  it('posts to Resend with a bearer key', async () => {
    const f = vi.fn(async () => new Response('{"id":"1"}', { status: 200 }));
    await resendEmailSender({ apiKey: 'k', from: 'a@b.test', fetch: f }).send({
      to: 'u@x.test',
      subject: 'Hi',
      text: 'body',
    });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'a@b.test',
      to: ['u@x.test'],
      subject: 'Hi',
      text: 'body',
    });
  });

  it('sends the HTML version, reply-to and extra headers when given', async () => {
    const f = vi.fn(async () => new Response('{"id":"1"}', { status: 200 }));
    await resendEmailSender({
      apiKey: 'k',
      from: 'a@b.test',
      replyTo: 'help@b.test',
      fetch: f,
    }).send({
      to: 'u@x.test',
      subject: 'Hi',
      text: 'body',
      html: '<p>body</p>',
      headers: { 'List-Unsubscribe': '<https://x.test/u>' },
    });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'a@b.test',
      to: ['u@x.test'],
      subject: 'Hi',
      text: 'body',
      html: '<p>body</p>',
      reply_to: 'help@b.test',
      headers: { 'List-Unsubscribe': '<https://x.test/u>' },
    });
  });

  it('never leaks the body or link on failure', async () => {
    const f = vi.fn(async () => new Response(`boom: ${LINK}`, { status: 500 }));
    const sender = resendEmailSender({ apiKey: 'k', from: 'a@b.test', fetch: f });
    const error = await sender
      .send({ to: 'u@x.test', subject: 'Reset', text: LINK, html: `<a href="${LINK}">x</a>` })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Resend request failed with status 500');
    expect((error as Error).message).not.toMatch(/SECRET/);
  });

  it('sends an idempotency key as its header, never in the body', async () => {
    const f = vi.fn(async () => new Response('{"id":"1"}', { status: 200 }));
    await resendEmailSender({ apiKey: 'k', from: 'a@b.test', fetch: f }).send({
      to: 'u@x.test',
      subject: 'Hi',
      text: 'body',
      idempotencyKey: 'posts-digest/2026-W51/usr_1',
    });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe(
      'posts-digest/2026-W51/usr_1',
    );
    expect(JSON.parse(init.body as string)).not.toHaveProperty('idempotencyKey');
  });

  it("tells a rate limit apart, with Resend's wait", async () => {
    const f = vi.fn(
      async () => new Response('slow down', { status: 429, headers: { 'retry-after': '2' } }),
    );
    const error = await resendEmailSender({ apiKey: 'k', from: 'a@b.test', fetch: f })
      .send({ to: 'u@x.test', subject: 'Hi', text: 'body' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as EmailSendError).status).toBe(429);
    expect((error as EmailSendError).retryAfterSeconds).toBe(2);
    const bare = vi.fn(async () => new Response('', { status: 429 }));
    const plain = await resendEmailSender({ apiKey: 'k', from: 'a@b.test', fetch: bare })
      .send({ to: 'u@x.test', subject: 'Hi', text: 'body' })
      .catch((e: unknown) => e);
    expect((plain as EmailSendError).retryAfterSeconds).toBeNull();
  });
});

describe('emailSenderFor', () => {
  const base = { APP_ENV: 'production' as const };
  it('uses unconfigured without both Resend settings', () => {
    expect(emailSenderFor(base)).toBe(unconfiguredEmailSender);
    expect(emailSenderFor({ ...base, RESEND_API_KEY: 'k' })).toBe(unconfiguredEmailSender);
  });
  it('uses Resend when both are set', () => {
    const s = emailSenderFor({ ...base, RESEND_API_KEY: 'k', EMAIL_FROM: 'a@b.test' });
    expect(s).not.toBe(unconfiguredEmailSender);
  });
  it('keeps the logging sender for development', () => {
    expect(emailSenderFor({ APP_ENV: 'development' })).toBe(loggingEmailSender);
  });
  it('counts only the senders whose mail reaches an inbox', () => {
    expect(reachesInbox(unconfiguredEmailSender)).toBe(false);
    expect(reachesInbox(loggingEmailSender)).toBe(false);
    expect(reachesInbox(inMemoryEmailSender)).toBe(true);
    expect(reachesInbox(resendEmailSender({ apiKey: 'k', from: 'a@b.test' }))).toBe(true);
  });
});

describe('reset email timing', () => {
  it('responds before a slow sender finishes', async () => {
    const address = uniqueEmail('slow');
    await signUp(address);
    const pending: Promise<unknown>[] = [];
    let delivered = false;
    const slow: EmailSender = {
      async send() {
        await new Promise((r) => setTimeout(r, 2000));
        delivered = true;
      },
    };
    const { db, close } = createDb(env.DATABASE_URL as string);
    try {
      const auth = createAuth(env as never, db, {
        email: slow,
        waitUntil: (p) => {
          pending.push(p);
        },
      });
      const start = Date.now();
      const r = await auth.handler(
        new Request(`${BASE}/api/auth/request-password-reset`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE },
          body: JSON.stringify({ email: address, redirectTo: '/reset-password' }),
        }),
      );
      expect(r.status).toBe(200);
      expect(Date.now() - start).toBeLessThan(1000);
      expect(delivered).toBe(false);
      await Promise.all(pending);
      expect(delivered).toBe(true);
    } finally {
      await close();
    }
  });

  it('answers a sign-up before a slow sender finishes the confirmation email', async () => {
    const pending: Promise<unknown>[] = [];
    let delivered = false;
    const slow: EmailSender = {
      async send() {
        await new Promise((r) => setTimeout(r, 2000));
        delivered = true;
      },
    };
    const { db, close } = createDb(env.DATABASE_URL as string);
    try {
      const auth = createAuth(env as never, db, {
        email: slow,
        waitUntil: (p) => {
          pending.push(p);
        },
      });
      const start = Date.now();
      const r = await auth.handler(
        new Request(`${BASE}/api/auth/sign-up/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: BASE },
          body: JSON.stringify({
            email: uniqueEmail('slow-confirm'),
            password: PASSWORD,
            name: 'Slow Mail',
            acceptTerms: true,
          }),
        }),
      );
      expect(r.status).toBe(200);
      expect(Date.now() - start).toBeLessThan(1500);
      expect(delivered).toBe(false);
      await Promise.all(pending);
      expect(delivered).toBe(true);
    } finally {
      await close();
    }
  });
});
