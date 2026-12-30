import { sql } from 'drizzle-orm';
import { check, pgTable, smallint, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Unused since self-hosted instances stopped asking for a license key. The table stays because
 * migrations are never rewritten and dropping it changes live databases; a later migration can.
 * System table, deliberately NOT under row-level security: one row (id = 1), not tenant data.
 */
export const instanceLicense = pgTable(
  'instance_license',
  {
    id: smallint('id').primaryKey().default(1),
    licenseKey: text('license_key').notNull(),
    updatedBy: text('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [check('instance_license_single_row', sql`${table.id} = 1`)],
);

export type InstanceLicenseRow = typeof instanceLicense.$inferSelect;
