import { env } from 'cloudflare:workers';
import { expect } from 'vitest';
import { app } from '../src/app';
import type { Env } from '../src/env';

/*
 * The durable limits are Workers Rate Limiting bindings. The test pool has none (wrangler.jsonc
 * declares them only in the staging and production blocks), so each test passes fake bindings
 * through `app.request(path, init, env, executionCtx)`. A fake counts per key in a Map it closes
 * over: sharing one fake across env objects stands in for two isolates hitting one namespace.
 */

export type Envelope<T> = { data: T | null; error: { code: string; message: string } | null };
export type RateLimitBindings = Partial<
  Pick<Env, 'RL_AUTH' | 'RL_DIAL' | 'RL_VOICE_TOKEN' | 'RL_MESSAGE_SEND'>
>;

export const LIMITED_MESSAGE = 'Too many requests. Wait a minute and try again.';

export interface FakeLimiter {
  binding: RateLimit;
  keys: string[];
}

export function fakeLimiter(limit: number): FakeLimiter {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    binding: {
      limit: async ({ key }) => {
        keys.push(key);
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return { success: n <= limit };
      },
    },
  };
}

export const brokenLimiter: RateLimit = {
  limit: async () => {
    throw new Error('rate limiter unavailable');
  },
};

export function envWith(bindings: RateLimitBindings): Env {
  return { ...env, ...bindings } as unknown as Env;
}

export interface Sent {
  response: Response;
  /** waitUntil calls the request made: requestDb registers one to close its connection. */
  backgroundTasks: number;
}

/** Sends through the app with `targetEnv`, then waits for every background task it started. */
export async function send(path: string, init: RequestInit, targetEnv: Env): Promise<Sent> {
  const pending: Promise<unknown>[] = [];
  const executionCtx = {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  const response = await app.request(path, init, targetEnv, executionCtx);
  await Promise.allSettled(pending);
  return { response, backgroundTasks: pending.length };
}

/** The 429 `rate_limited` envelope every limit answers with, and its Retry-After. */
export async function expectLimited(response: Response): Promise<void> {
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('60');
  const body = (await response.json()) as Envelope<unknown>;
  expect(body).toEqual({ data: null, error: { code: 'rate_limited', message: LIMITED_MESSAGE } });
}
