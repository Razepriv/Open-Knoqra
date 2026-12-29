import { env } from 'cloudflare:workers';
import { cronRun, organization } from '@knoqra/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { CRON_JOBS, type CronJob } from '../src/cron/jobs';
import { forEachOrganization, handleScheduled } from '../src/cron/run';
import { setErrorReporter } from '../src/observability/report';
import { withAdminDb } from './helpers';

const EVERY_FIVE = '*/5 * * * *';

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;

function controller(cron: string): ScheduledController {
  return { cron, scheduledTime: Date.now(), noRetry() {} } as ScheduledController;
}

const names: string[] = [];

function job(label: string, run: CronJob['run']): CronJob {
  const name = `test-${label}-${crypto.randomUUID().slice(0, 8)}`;
  names.push(name);
  return { name, cron: EVERY_FIVE, maxIntervalMinutes: 10, run };
}

function readRun(name: string) {
  return withAdminDb(async (db) => {
    const rows = await db.select().from(cronRun).where(eq(cronRun.name, name));
    return rows[0];
  });
}

afterEach(() => {
  setErrorReporter(null);
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (names.length === 0) return;
  await withAdminDb((db) => db.delete(cronRun).where(inArray(cronRun.name, names)));
});

describe('handleScheduled', () => {
  it('runs every job on the expression, each recorded, even after one fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('first job exploded');
    const first = job('first', async () => {
      throw failure;
    });
    const secondRun = vi.fn(async () => undefined);
    const second = job('second', secondRun);
    await expect(handleScheduled(controller(EVERY_FIVE), env, ctx, [first, second])).rejects.toBe(
      failure,
    );
    expect(secondRun).toHaveBeenCalledTimes(1);
    expect((await readRun(first.name))?.lastStatus).toBe('error');
    expect((await readRun(second.name))?.lastStatus).toBe('ok');
  });

  it('hands each job the time the invocation was scheduled for, not when the job starts', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const scheduledTime = Date.UTC(2026, 10, 24, 10, 0, 0);
    const seen: unknown[] = [];
    // The first job takes a while: the second still gets the invocation's scheduled time.
    const slow = job('slow', async (_env, _ctx, scheduledAt) => {
      seen.push(scheduledAt);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const next = job('next', async (_env, _ctx, scheduledAt) => {
      seen.push(scheduledAt);
    });
    await handleScheduled(
      { cron: EVERY_FIVE, scheduledTime, noRetry() {} } as ScheduledController,
      env,
      ctx,
      [slow, next],
    );
    expect(seen).toEqual([new Date(scheduledTime), new Date(scheduledTime)]);
  });

  it('records a successful run as ok with its duration', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const run = vi.fn(async () => undefined);
    const okJob = job('ok', run);

    await handleScheduled(controller(EVERY_FIVE), env, ctx, [okJob]);

    expect(run).toHaveBeenCalledTimes(1);
    const row = await readRun(okJob.name);
    expect(row?.lastStatus).toBe('ok');
    expect(row?.lastDurationMs).toBeGreaterThanOrEqual(0);
    expect(row?.lastFinishedAt).toBeInstanceOf(Date);
  });

  it('records a failed run as error, reports it and rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reporter = vi.fn();
    setErrorReporter(reporter);
    const failure = new Error('job exploded');
    const failingJob = job('fail', async () => {
      throw failure;
    });

    await expect(handleScheduled(controller(EVERY_FIVE), env, ctx, [failingJob])).rejects.toBe(
      failure,
    );

    const row = await readRun(failingJob.name);
    expect(row?.lastStatus).toBe('error');
    expect(row?.lastDurationMs).toBeGreaterThanOrEqual(0);
    expect(reporter).toHaveBeenCalledWith(failure, expect.objectContaining({ where: 'cron' }));
  });

  it('logs and reports a connection failure', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const reporter = vi.fn();
    setErrorReporter(reporter);
    const run = vi.fn(async () => undefined);
    // No DATABASE_URL and no Hyperdrive binding: resolving the connection string throws.
    const broken = {
      ...env,
      DATABASE_URL: undefined,
      HYPERDRIVE: undefined,
    } as unknown as typeof env;

    await expect(
      handleScheduled(controller(EVERY_FIVE), broken, ctx, [job('broken', run)]),
    ).rejects.toThrow();

    expect(run).not.toHaveBeenCalled();
    expect(reporter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ where: 'cron' }),
    );
    expect(errors.mock.calls.some((call) => String(call[0]).includes('cron.failed'))).toBe(true);
  });

  it('logs an unknown cron and writes nothing', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const run = vi.fn(async () => undefined);
    const idle = job('idle', run);

    await expect(
      handleScheduled(controller('0 3 * * *'), env, ctx, [idle]),
    ).resolves.toBeUndefined();

    expect(run).not.toHaveBeenCalled();
    expect(await readRun(idle.name)).toBeUndefined();
    const lines = warn.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes('cron.unknown') && line.includes('0 3 * * *'))).toBe(
      true,
    );
  });
});

describe('CRON_JOBS', () => {
  it('registers the planned jobs on their crons', () => {
    expect(CRON_JOBS.map((j) => [j.name, j.cron])).toEqual([
      ['stale-call-sweep', '*/5 * * * *'],
      ['balance-poll', '*/30 * * * *'],
      ['ledger-reconcile', '15 3 * * *'],
      ['message-dispatch-sweep', '*/5 * * * *'],
      ['messaging-status', '*/30 * * * *'],
      ['whatsapp-template-sync', '*/5 * * * *'],
      ['media-draft-sweep', '*/30 * * * *'],
      ['message-hold-sweep', '*/30 * * * *'],
      ['raw-event-purge', '15 3 * * *'],
      ['provider-event-recovery', '*/5 * * * *'],
      ['inbound-media-retry', '*/5 * * * *'],
    ]);
  });
});

describe('forEachOrganization', () => {
  const made: string[] = [];
  /** Three organizations that sort last, and the cursor just before them. */
  async function threeOrgs(): Promise<{ ids: string[]; afterId: string }> {
    const prefix = `zzzz_cron_${crypto.randomUUID().replaceAll('-', '')}`;
    const ids = ['a', 'b', 'c'].map((suffix) => `${prefix}_${suffix}`);
    made.push(...ids);
    await withAdminDb((db) =>
      db
        .insert(organization)
        .values(ids.map((id) => ({ id, name: id, slug: id, createdAt: new Date() }))),
    );
    return { ids, afterId: prefix };
  }
  afterEach(async () => {
    const ids = made.splice(0);
    await withAdminDb((db) => db.delete(organization).where(inArray(organization.id, ids)));
  });

  /** A job that walks the three organizations, failing for those `fails` picks. */
  const walk = (label: string, afterId: string, visit: (orgId: string) => void) =>
    job(label, () =>
      withAdminDb((db) => forEachOrganization(db, async (id) => visit(id), 1, { afterId })),
    );

  it('visits every organization past a failure, reports it once and records the job ok', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reporter = vi.fn();
    setErrorReporter(reporter);
    const { ids, afterId } = await threeOrgs();
    const visited: string[] = [];
    const some = walk('some-fail', afterId, (orgId) => {
      visited.push(orgId);
      if (orgId === ids[0]) throw new TypeError('secret +12025550100');
      if (orgId === ids[1]) throw new RangeError('secret');
    });
    await handleScheduled(controller(EVERY_FIVE), env, ctx, [some]);

    expect(visited).toEqual(ids);
    // One broken workspace does not turn the job (and the health check) red.
    expect((await readRun(some.name))?.lastStatus).toBe('ok');
    expect(reporter).toHaveBeenCalledTimes(1);
    const [error, context] = reporter.mock.calls[0] ?? [];
    expect(context).toMatchObject({ where: 'cron' });
    expect((error as Error).message).toBe('2 of 3 workspaces failed (TypeError x1, RangeError x1)');
    expect((error as Error).cause).toBeUndefined();
  });

  it('fails the job when every organization failed, reported once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reporter = vi.fn();
    setErrorReporter(reporter);
    const { ids, afterId } = await threeOrgs();
    const visited: string[] = [];
    const all = walk('all-fail', afterId, (orgId) => {
      visited.push(orgId);
      throw new TypeError('secret');
    });
    await expect(handleScheduled(controller(EVERY_FIVE), env, ctx, [all])).rejects.toThrow(
      '3 of 3 workspaces failed (TypeError x3)',
    );
    expect(visited).toEqual(ids);
    expect((await readRun(all.name))?.lastStatus).toBe('error');
    expect(reporter).toHaveBeenCalledTimes(1);
  });
});
