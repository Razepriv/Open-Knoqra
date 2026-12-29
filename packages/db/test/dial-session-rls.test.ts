import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  contact,
  createDb,
  dialSession,
  dialSessionItem,
  organization,
  user,
  withTenant,
} from '../src/index';
import { runMigrations } from '../src/migrate';
import { appUrl, migrationUrl, pgMessage } from './helpers';

/** Tenant isolation of the power dialer's call lists. */

const admin = createDb(migrationUrl);
const app = createDb(appUrl);
const db = app.db;

const TABLES = ['dial_session', 'dial_session_item'];
const USER_ID = 'user_dial_1';

beforeAll(async () => {
  await runMigrations(migrationUrl);
  const now = new Date();
  await admin.db
    .insert(organization)
    .values([
      { id: 'org_a', name: 'Org A', slug: 'org-a', createdAt: now },
      { id: 'org_b', name: 'Org B', slug: 'org-b', createdAt: now },
    ])
    .onConflictDoNothing();
  await admin.db
    .insert(user)
    .values({ id: USER_ID, name: 'Pat', email: 'pat-dial@example.test' })
    .onConflictDoNothing();
});

beforeEach(async () => {
  await admin.db.execute(sql`truncate table contact, dial_session, dial_session_item cascade`);
});

afterAll(async () => {
  await app.close();
  await admin.close();
});

const first = <T>(rows: T[]): T => {
  if (!rows[0]) throw new Error('insert returned no row');
  return rows[0];
};

/** A contact, a list and its one item, all in `orgId`. */
const seed = (orgId: string) =>
  withTenant(db, orgId, async (tx) => {
    const person = first(
      await tx
        .insert(contact)
        .values({ organizationId: orgId, displayName: 'Ana', phoneE164: '+12025550101' })
        .returning(),
    );
    const list = first(
      await tx
        .insert(dialSession)
        .values({ organizationId: orgId, ownerUserId: USER_ID, name: 'Leads' })
        .returning(),
    );
    const item = first(
      await tx
        .insert(dialSessionItem)
        .values({
          organizationId: orgId,
          sessionId: list.id,
          contactId: person.id,
          position: 0,
        })
        .returning(),
    );
    return { person, list, item };
  });

describe('call lists', () => {
  it('force row-level security with the tenant policy', async () => {
    const result = await db.execute<{ table: string; enabled: boolean; forced: boolean }>(sql`
      select c.relname as "table", c.relrowsecurity as enabled, c.relforcerowsecurity as forced
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('dial_session', 'dial_session_item')
      order by c.relname`);
    expect(result.rows).toEqual(TABLES.map((table) => ({ table, enabled: true, forced: true })));
    const policies = await db.execute<{ tablename: string }>(
      sql`select tablename from pg_policies where policyname = 'tenant_isolation'`,
    );
    expect(policies.rows.map((r) => r.tablename)).toEqual(expect.arrayContaining(TABLES));
  });

  it('are read by their own workspace only', async () => {
    await seed('org_a');
    for (const table of [dialSession, dialSessionItem]) {
      expect(await withTenant(db, 'org_a', (tx) => tx.select().from(table))).toHaveLength(1);
      expect(await withTenant(db, 'org_b', (tx) => tx.select().from(table))).toHaveLength(0);
      // With no workspace set, nothing at all.
      expect(await db.select().from(table)).toHaveLength(0);
    }
  });

  it('are changed and deleted by their own workspace only', async () => {
    await seed('org_a');
    const outcomes = [
      await withTenant(db, 'org_b', (tx) =>
        tx.update(dialSession).set({ name: 'Edited' }).returning(),
      ),
      await withTenant(db, 'org_b', (tx) =>
        tx.update(dialSessionItem).set({ callId: 'cl_other' }).returning(),
      ),
      await withTenant(db, 'org_b', (tx) => tx.delete(dialSessionItem).returning()),
      await withTenant(db, 'org_b', (tx) => tx.delete(dialSession).returning()),
    ];
    expect(outcomes).toEqual([[], [], [], []]);
    expect(await admin.db.select().from(dialSession)).toMatchObject([{ name: 'Leads' }]);
    expect(await admin.db.select().from(dialSessionItem)).toMatchObject([{ callId: null }]);
  });

  it('cannot be written into another workspace, nor point at its lists or contacts', async () => {
    const a = await seed('org_a');
    const b = await seed('org_b');
    const stamped = withTenant(db, 'org_b', (tx) =>
      tx
        .insert(dialSession)
        .values({ organizationId: 'org_a', ownerUserId: USER_ID, name: 'Planted' }),
    );
    await expect(stamped.catch(pgMessage)).resolves.toMatch(/row-level security/);
    const item = (sessionId: string, contactId: string) =>
      withTenant(db, 'org_b', (tx) =>
        tx
          .insert(dialSessionItem)
          .values({ organizationId: 'org_b', sessionId, contactId, position: 1 }),
      );
    await expect(item(a.list.id, b.person.id).catch(pgMessage)).resolves.toMatch(/foreign key/);
    await expect(item(b.list.id, a.person.id).catch(pgMessage)).resolves.toMatch(/foreign key/);
  });
});
