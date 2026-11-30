import { env } from 'cloudflare:workers';
import { createDb, user } from '@knoqra/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createAuth } from '../src/auth/auth';
import type { Env } from '../src/env';
import { AUTH_MAX_BODY_BYTES } from '../src/middleware/auth-body-limit';
import { api, authPost, BASE, PASSWORD, signUp, uniqueEmail, withAdminDb } from './helpers';

/*
 * The auth routes take requests from anyone, signed in or not. A request body over a small bound
 * is refused before Better Auth reads it, and the profile image field Better Auth accepts (and
 * KNOQRA never uses) is never stored, so a sign-up cannot fill the shared database.
 */

type Envelope = { data: null; error: { code: string; message: string } };

function signUpBody(email: string, extra: Record<string, unknown> = {}) {
  return { name: 'Body Limit', email, password: PASSWORD, acceptTerms: true, ...extra };
}

async function storedUser(email: string) {
  return withAdminDb(async (db) => {
    const [row] = await db
      .select({ id: user.id, image: user.image })
      .from(user)
      .where(eq(user.email, email.toLowerCase()));
    return row;
  });
}

async function expectTooLarge(response: Response): Promise<void> {
  expect(response.status).toBe(413);
  expect((await response.json()) as Envelope).toEqual({
    data: null,
    error: { code: 'payload_too_large', message: 'Request body is too large.' },
  });
}

describe('request body limit on /api/auth', () => {
  it('refuses a sign-up with a huge image and stores nothing', async () => {
    const email = uniqueEmail('big-image');
    const r = await authPost(
      '/api/auth/sign-up/email',
      signUpBody(email, { image: 'a'.repeat(1_000_000) }),
    );
    await expectTooLarge(r);
    expect(await storedUser(email)).toBeUndefined();
  });

  it('refuses a sign-up padded with an unknown field and stores nothing', async () => {
    const email = uniqueEmail('big-junk');
    const r = await authPost(
      '/api/auth/sign-up/email',
      signUpBody(email, { junk: 'b'.repeat(2_000_000) }),
    );
    await expectTooLarge(r);
    expect(await storedUser(email)).toBeUndefined();
  });

  it('refuses an oversize body sent without a Content-Length', async () => {
    const email = uniqueEmail('big-stream');
    const text = JSON.stringify(signUpBody(email, { junk: 'c'.repeat(AUTH_MAX_BODY_BYTES) }));
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Several chunks, so the limit is met while the body is still arriving.
        for (let at = 0; at < bytes.length; at += 4096)
          controller.enqueue(bytes.slice(at, at + 4096));
        controller.close();
      },
    });
    const r = await api('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body,
      duplex: 'half',
    } as RequestInit);
    await expectTooLarge(r);
    expect(await storedUser(email)).toBeUndefined();
  });

  it('refuses an oversize body on other auth routes too', async () => {
    const r = await authPost('/api/auth/sign-in/email', {
      email: uniqueEmail('big-sign-in'),
      password: 'p'.repeat(AUTH_MAX_BODY_BYTES),
    });
    await expectTooLarge(r);
  });

  it('accepts the largest sign-up the Desk and the app can send', async () => {
    const email = uniqueEmail('largest-legit');
    // The longest name the API accepts, in 4-byte characters, and a password at Better Auth's
    // 128-character maximum full of characters JSON escapes.
    const body = {
      name: '\u{1F600}'.repeat(120),
      email,
      password: '"\\'.repeat(64),
      newsletter: true,
      acceptTerms: true,
      callbackURL: `${BASE}/`,
      rememberMe: true,
    };
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThan(
      AUTH_MAX_BODY_BYTES / 8,
    );
    const r = await authPost('/api/auth/sign-up/email', body);
    expect(r.status).toBe(200);
    expect(await storedUser(email)).toBeDefined();
  });

  it('accepts a body of exactly the limit', async () => {
    const email = uniqueEmail('at-limit');
    const base = JSON.stringify(signUpBody(email, { pad: '' }));
    const pad = 'd'.repeat(AUTH_MAX_BODY_BYTES - new TextEncoder().encode(base).length);
    const text = JSON.stringify(signUpBody(email, { pad }));
    expect(new TextEncoder().encode(text).length).toBe(AUTH_MAX_BODY_BYTES);
    const r = await api('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: text,
    });
    expect(r.status).toBe(200);
  });
});

describe('the profile image field', () => {
  it('is never stored from a sign-up', async () => {
    const email = uniqueEmail('small-image');
    const r = await authPost(
      '/api/auth/sign-up/email',
      signUpBody(email, { image: 'https://images.example.test/me.png' }),
    );
    expect(r.status).toBe(200);
    const { user: answered } = (await r.json()) as { user: { image?: string | null } };
    expect(answered.image ?? null).toBeNull();
    expect((await storedUser(email))?.image).toBeNull();
  });

  it('is never written by a user update', async () => {
    const email = uniqueEmail('update-image');
    await signUp(email);
    const stored = await storedUser(email);
    if (!stored) throw new Error('the account was not created');
    const handle = createDb(env.DATABASE_URL as string);
    try {
      const context = await createAuth(env as unknown as Env, handle.db).$context;
      await context.internalAdapter.updateUser(stored.id, {
        image: 'https://images.example.test/later.png',
        name: 'Still Here',
      });
    } finally {
      await handle.close();
    }
    const after = await withAdminDb(async (db) => {
      const [row] = await db
        .select({ image: user.image, name: user.name })
        .from(user)
        .where(eq(user.id, stored.id));
      return row;
    });
    expect(after).toEqual({ image: null, name: 'Still Here' });
  });
});
