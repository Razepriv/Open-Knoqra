import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, member, organization, user } from '../src/index';
import { runMigrations } from '../src/migrate';
import { migrationUrl, pgMessage } from './helpers';

const admin = createDb(migrationUrl);
const MIGRATION = fileURLToPath(
  new URL('../migrations/0021_teams_foundation.sql', import.meta.url),
);
const ORG = 'org_tf';
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

beforeAll(async () => {
  await runMigrations(migrationUrl);
  await admin.db
    .insert(organization)
    .values({ id: ORG, name: 'Org TF', slug: 'org-tf', createdAt: new Date() })
    .onConflictDoNothing();
  await admin.db
    .insert(user)
    .values([
      { id: 'user_tf_1', name: 'Pat', email: 'pat-tf@example.test' },
      { id: 'user_tf_2', name: 'Sam', email: 'sam-tf@example.test' },
    ])
    .onConflictDoNothing();
});

afterAll(async () => {
  await admin.db.delete(member).where(eq(member.organizationId, ORG));
  await admin.close();
});

describe('core 0021 teams foundation', () => {
  it('allows one member row per workspace and user', async () => {
    await admin.db.delete(member).where(eq(member.organizationId, ORG));
    await admin.db.insert(member).values({
      id: 'm_tf_1',
      organizationId: ORG,
      userId: 'user_tf_1',
      role: 'member',
      createdAt: at(1),
    });
    const again = admin.db.insert(member).values({
      id: 'm_tf_2',
      organizationId: ORG,
      userId: 'user_tf_1',
      role: 'member',
      createdAt: at(2),
    });
    await expect(again.catch(pgMessage)).resolves.toMatch(/member_organization_id_user_id_unique/);
  });

  it('dedupes existing repeats: the most privileged role wins, then the oldest row', async () => {
    const statements = (await readFile(MIGRATION, 'utf8')).split('--> statement-breakpoint');
    const dedupe = statements.find((s) => s.includes('row_number()'));
    if (!dedupe) throw new Error('0021 has no dedupe statement');
    // On a session-local copy: a temporary table named "member" comes first on the search path,
    // so the migration's own statement runs against it, and the shared table (with the unique
    // index other suites running at the same time rely on) is never touched or locked.
    const left = await admin.db.transaction(async (tx) => {
      await tx.execute(
        sql`create temporary table member (like public.member including defaults) on commit drop`,
      );
      await tx.insert(member).values([
        {
          id: 'm_tf_a',
          organizationId: ORG,
          userId: 'user_tf_1',
          role: 'member',
          createdAt: at(1),
        },
        { id: 'm_tf_b', organizationId: ORG, userId: 'user_tf_1', role: 'owner', createdAt: at(2) },
        {
          id: 'm_tf_c',
          organizationId: ORG,
          userId: 'user_tf_2',
          role: 'member',
          createdAt: at(3),
        },
        {
          id: 'm_tf_d',
          organizationId: ORG,
          userId: 'user_tf_2',
          role: 'member',
          createdAt: at(4),
        },
      ]);
      await tx.execute(sql.raw(dedupe));
      return tx.select({ id: member.id }).from(member).orderBy(asc(member.id));
    });
    expect(left.map((r) => r.id)).toEqual(['m_tf_b', 'm_tf_c']);
  });

  it('gives task, timeline_event, contact_permission_event and voicemail an (organization_id, id) key', async () => {
    const result = await admin.db.execute<{ name: string }>(sql`
      select conname as name from pg_constraint
      where contype = 'u' and conname in (
        'task_organization_id_id_unique', 'timeline_event_organization_id_id_unique',
        'contact_permission_event_organization_id_id_unique', 'voicemail_organization_id_id_unique')
      order by conname`);
    expect(result.rows.map((r) => r.name)).toEqual([
      'contact_permission_event_organization_id_id_unique',
      'task_organization_id_id_unique',
      'timeline_event_organization_id_id_unique',
      'voicemail_organization_id_id_unique',
    ]);
  });
});
